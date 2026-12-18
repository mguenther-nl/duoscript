// DuoScript reconstruction – encoder and decoder
// See duoscript-reconstruction-spec.md for the format.
//
// Build:  g++ -O2 -std=c++17 duoscript.cpp -o duoscript
// Use:    duoscript encode <in.txt> <out.pcx> [nbx nby] [cellpx]
//         duoscript decode <in.pcx> <out.txt>
//
// Text is compressed with 12-bit LZW and protected by a CRC-16. Images are PCX: the encoder writes
// 1-bit monochrome at 300 dpi; the decoder reads 1-bit or 8-bit PCX.
// In 8-bit images, dark pixels (below 64) are black, light ones (above 192)
// white, and anything in between counts as an erasure (a hole or an
// unreadable spot).

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace duo {

constexpr int BW = 28;      // block width in cells
constexpr int BH = 40;      // block height in cells
constexpr int F = 12;       // corner square size in cells
constexpr int G = 2;        // separator width in cells (ruler + solid line)
constexpr int X0 = F + 1;   // position of the solid top/left line
constexpr int Y0 = F + 1;
constexpr uint32_t SEED = 1992;

using Cell = std::pair<int, int>;   // (row, col) in the logical data area

// ---------- Hamming(7,4): [p1,p2,d1,p3,d2,d3,d4] ----------
std::array<uint8_t, 7> hamming(int n) {
    int d1 = (n >> 3) & 1, d2 = (n >> 2) & 1, d3 = (n >> 1) & 1, d4 = n & 1;
    return {uint8_t(d1 ^ d2 ^ d4), uint8_t(d1 ^ d3 ^ d4), uint8_t(d1),
            uint8_t(d2 ^ d3 ^ d4), uint8_t(d2), uint8_t(d3), uint8_t(d4)};
}

// ---------- slot layout (section 4 of the spec) ----------
struct Layout {
    int nbx, nby, Hc, Wc, ncw;
    std::vector<std::array<Cell, 7>> pos;   // pos[slot][bit]
};

Layout layout(int nbx, int nby) {
    Layout L{nbx, nby, nby * BH, nbx * BW, 0, {}};
    int hy = L.Hc / 2, hx = L.Wc / 2;
    std::vector<std::vector<Cell>> quads;
    const int order[4][2] = {{0, 0}, {0, 1}, {1, 0}, {1, 1}};   // TL, TR, BL, BR
    for (auto& o : order) {
        int y0 = o[0] ? hy : 0, y1 = o[0] ? L.Hc : hy;
        int x0 = o[1] ? hx : 0, x1 = o[1] ? L.Wc : hx;
        std::vector<Cell> q;
        if (y1 - y0 >= x1 - x0) {                       // row-major
            for (int y = y0; y < y1; ++y) for (int x = x0; x < x1; ++x) q.push_back({y, x});
        } else {                                        // column-major
            for (int x = x0; x < x1; ++x) for (int y = y0; y < y1; ++y) q.push_back({y, x});
        }
        quads.push_back(q);
    }
    size_t Q = quads[0].size();
    for (auto& q : quads) Q = std::min(Q, q.size());
    int half = int(Q / 2);
    std::vector<std::vector<Cell>> A(4), B(4);
    for (int i = 0; i < 4; ++i) {
        int k = (i * half + 3) / 4;                     // roll left by ceil(i*half/4)
        for (int t = 0; t < half; ++t) {
            A[i].push_back(quads[i][(t + k) % half]);
            B[i].push_back(quads[i][half + (t + k) % half]);
        }
    }
    L.ncw = (8 * half) / 7 / 4 * 4;
    L.pos.resize(L.ncw);
    std::array<int, 4> pa{}, pb{};
    for (int j = 0; j < L.ncw; ++j) {
        for (int b = 0; b < 6; b += 2) {
            int e = (j % 2 == 0) ? b : b + 1, o = (j % 2 == 0) ? b + 1 : b;   // alternate halves
            int q = (j + b / 2) % 4;
            L.pos[j][e] = A[q][pa[q]++];
            L.pos[j][o] = B[q][pb[q]++];
        }
        int q = (j + 3) % 4;
        L.pos[j][6] = (pa[q] <= pb[q]) ? A[q][pa[q]++] : B[q][pb[q]++];
    }
    return L;
}

// ---------- shuffle: Fisher–Yates driven by Borland C++'s rand() ----------
std::vector<int> permutation(int n, uint32_t seed = SEED) {
    std::vector<int> p(n);
    for (int i = 0; i < n; ++i) p[i] = i;
    uint32_t s = seed;
    auto rnd = [&s]() { s = s * 22695477u + 1u; return int((s >> 16) & 0x7FFF); };
    for (int i = n - 1; i > 0; --i) std::swap(p[i], p[rnd() % (i + 1)]);
    return p;   // data nibble i goes to slot p[i]
}


// ---------- LZW: 0-255 literals, 256 = END, new codes from 257, max 12 bits ----------
// Width of the m-th code (m = 1, 2, ...): n = min(257 + m - 1, 4096) codes are
// defined; width = max(9, bit length of n - 1). Bits are packed MSB first.
int lzwWidth(long m) {
    long n = std::min(257 + m - 1, 4096L), w = 9;
    while ((1L << w) < n) ++w;
    return int(w);
}
std::vector<uint8_t> lzwEncode(const std::string& in) {
    std::unordered_map<int, int> dict;   // (prefix << 8 | byte) -> code
    std::vector<uint8_t> out;
    unsigned long acc = 0; int nb = 0; long m = 0;
    auto put = [&](int code) {
        int w = lzwWidth(++m);
        acc = (acc << w) | unsigned(code); nb += w;
        while (nb >= 8) { nb -= 8; out.push_back(uint8_t((acc >> nb) & 0xFF)); }
        acc &= (1UL << nb) - 1;
    };
    int nxt = 257, w = -1;
    for (unsigned char ch : in) {
        if (w < 0) { w = ch; continue; }
        int key = (w << 8) | ch;
        auto it = dict.find(key);
        if (it != dict.end()) { w = it->second; continue; }
        put(w);
        if (nxt < 4096) dict[key] = nxt++;
        w = ch;
    }
    if (w >= 0) put(w);
    put(256);
    if (nb) out.push_back(uint8_t((acc << (8 - nb)) & 0xFF));
    return out;
}
std::string lzwDecode(const uint8_t* in, size_t len) {
    std::vector<int> prefix(4096, -1);
    std::vector<uint8_t> last(4096), first(4096);
    for (int i = 0; i < 256; ++i) { last[i] = first[i] = uint8_t(i); }
    std::string out, tmp;
    size_t pos = 0; long m = 0; int nxt = 257, prev = -1;
    for (;;) {
        int w = lzwWidth(++m), code = 0;
        for (int i = 0; i < w; ++i, ++pos)
            code = (code << 1) | ((pos >> 3) < len ? (in[pos >> 3] >> (7 - (pos & 7))) & 1 : 0);
        if (code == 256) break;
        if (code > nxt || (code == nxt && prev < 0)) throw std::runtime_error("bad LZW data – too much damage?");
        if (code == nxt) {                                // KwKwK case
            prefix[nxt] = prev; last[nxt] = first[prev]; first[nxt] = first[prev];
        } else if (prev >= 0 && nxt < 4096) {
            prefix[nxt] = prev; last[nxt] = first[code]; first[nxt] = first[prev];
        }
        tmp.clear();
        for (int c = code; c >= 0; c = prefix[c]) tmp.push_back(char(last[c]));
        out.append(tmp.rbegin(), tmp.rend());
        if (prev >= 0 && nxt < 4096) ++nxt;
        prev = code;
    }
    return out;
}

// ---------- CRC-16/CCITT-FALSE: polynomial 0x1021, start 0xFFFF ----------
unsigned crc16(const std::string& d) {
    unsigned crc = 0xFFFF;
    for (unsigned char c : d) {
        crc ^= unsigned(c) << 8;
        for (int b = 0; b < 8; ++b) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return crc;
}

// ---------- page geometry ----------
struct Geometry {
    int Wd, Hd, W, H;   // display data area and full page, in cells
};
Geometry geometry(int nbx, int nby) {
    Geometry g;
    g.Wd = nbx * BW + (nbx - 1) * G;
    g.Hd = nby * BH + (nby - 1) * G;
    g.W = X0 + 1 + g.Wd + F;
    g.H = Y0 + 1 + g.Hd + F;
    return g;
}
// logical data cell -> page cell
Cell toPage(int y, int x) {
    return {Y0 + 1 + (y / BH) * (BH + G) + y % BH, X0 + 1 + (x / BW) * (BW + G) + x % BW};
}

// ---------- encode ----------
std::vector<uint8_t> encodePage(const std::string& text, int nbx, int nby, Geometry& g) {
    Layout L = layout(nbx, nby);
    std::vector<uint8_t> comp = lzwEncode(text);
    size_t clen = comp.size();
    if (clen > 0xFFFF) throw std::runtime_error("text too long for the length header");

    std::vector<int> nib;
    auto push = [&nib](uint8_t b) { nib.push_back(b >> 4); nib.push_back(b & 15); };
    push(uint8_t(clen >> 8)); push(uint8_t(clen & 0xFF));
    for (uint8_t b : comp) push(b);
    unsigned crc = crc16(text);
    push(uint8_t(crc >> 8)); push(uint8_t(crc & 0xFF));
    if ((int)nib.size() > L.ncw) {
        std::ostringstream m;
        m << "text needs " << nib.size() / 2 << " bytes, code holds " << L.ncw / 2;
        throw std::runtime_error(m.str());
    }
    while ((int)nib.size() + 2 <= L.ncw) { nib.push_back(2); nib.push_back(0); }   // spaces
    while ((int)nib.size() < L.ncw) nib.push_back(0);

    std::vector<int> perm = permutation(L.ncw), slot(L.ncw);
    for (int i = 0; i < L.ncw; ++i) slot[perm[i]] = nib[i];

    g = geometry(nbx, nby);
    std::vector<uint8_t> page(size_t(g.W) * g.H, 0);   // 1 = black
    auto set = [&](int r, int c, uint8_t v) { page[size_t(r) * g.W + c] = v; };

    for (int j = 0; j < L.ncw; ++j) {
        auto cw = hamming(slot[j]);
        for (int b = 0; b < 7; ++b) {
            Cell pc = toPage(L.pos[j][b].first, L.pos[j][b].second);
            set(pc.first, pc.second, cw[b]);
        }
    }
    // inner separators: ruler, then solid line
    for (int by = 1; by < nby; ++by) {
        int r = Y0 + 1 + by * (BH + G) - G;
        for (int i = 0; i < g.Wd; ++i) { set(r, X0 + 1 + i, (i + 1) % 2); set(r + 1, X0 + 1 + i, 1); }
    }
    for (int bx = 1; bx < nbx; ++bx) {
        int c = X0 + 1 + bx * (BW + G) - G;
        for (int i = 0; i < g.Hd; ++i) { set(Y0 + 1 + i, c, (i + 1) % 2); set(Y0 + 1 + i, c + 1, 1); }
    }
    // outer top and left: solid line with ruler outside
    for (int i = 0; i <= g.Wd; ++i) { set(Y0, X0 + i, 1); set(Y0 - 1, X0 + i, (i + 1) % 2); }
    for (int i = 0; i <= g.Hd; ++i) { set(Y0 + i, X0, 1); set(Y0 + i, X0 - 1, (i + 1) % 2); }
    // corner squares
    int R = Y0 + 1 + g.Hd, C = X0 + 1 + g.Wd;
    const int corners[4][2] = {{Y0 - F, X0 - F}, {Y0 - F, C}, {R, X0 - F}, {R, C}};
    for (auto& k : corners)
        for (int r = 0; r < F; ++r) for (int c = 0; c < F; ++c) set(k[0] + r, k[1] + c, 1);
    return page;
}

// ---------- decode ----------
std::string decodePage(const std::vector<uint8_t>& img, int w, int h) {
    // bounding box of black pixels
    int top = h, left = w, bottom = -1, right = -1;
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x)
            if (img[size_t(y) * w + x] < 64) {
                top = std::min(top, y); bottom = std::max(bottom, y);
                left = std::min(left, x); right = std::max(right, x);
            }
    if (bottom < 0) throw std::runtime_error("no code found");
    // cell size from any corner square that survived (12 cells wide)
    auto black = [&](int y, int x) { return img[size_t(y) * w + x] < 64; };
    int run = 0;
    const int probes[4][3] = {{top, left, 1}, {top, right, -1}, {bottom, left, 1}, {bottom, right, -1}};
    for (auto& p : probes) {
        if (!black(p[0], p[1])) continue;
        int r = 0;
        while (p[1] + r * p[2] >= 0 && p[1] + r * p[2] < w && black(p[0], p[1] + r * p[2])) ++r;
        run = r; break;
    }
    if (run == 0) throw std::runtime_error("no corner square found");
    double c = run / double(F);
    // the corner squares start at cell (X0-F, Y0-F); shift the origin accordingly
    double ox = left - (X0 - F) * c, oy = top - (Y0 - F) * c;
    int Wcells = int((right - ox + 1) / c + 0.5), Hcells = int((bottom - oy + 1) / c + 0.5);
    int nbx = (Wcells - (X0 + 1 + F) + G) / (BW + G);
    int nby = (Hcells - (Y0 + 1 + F) + G) / (BH + G);
    if (nbx < 1 || nby < 1) throw std::runtime_error("could not determine code size");

    Layout L = layout(nbx, nby);
    // 0 = white, 1 = black, 2 = erased
    auto sample = [&](int y, int x) -> int {
        Cell pc = toPage(y, x);
        int px = int(ox + (pc.second + 0.5) * c), py = int(oy + (pc.first + 0.5) * c);
        if (px < 0 || py < 0 || px >= w || py >= h) return 2;
        uint8_t v = img[size_t(py) * w + px];
        return v < 64 ? 1 : (v > 192 ? 0 : 2);
    };
    std::array<std::array<uint8_t, 7>, 16> CW;
    for (int n = 0; n < 16; ++n) CW[n] = hamming(n);

    std::vector<int> slot(L.ncw);
    for (int j = 0; j < L.ncw; ++j) {
        int bits[7];
        for (int b = 0; b < 7; ++b) bits[b] = sample(L.pos[j][b].first, L.pos[j][b].second);
        int best = 0, bestd = 99;
        for (int n = 0; n < 16; ++n) {
            int d = 0;
            for (int b = 0; b < 7; ++b) if (bits[b] != 2 && bits[b] != CW[n][b]) ++d;
            if (d < bestd) { bestd = d; best = n; }
        }
        slot[j] = best;
    }
    std::vector<int> perm = permutation(L.ncw);
    std::vector<uint8_t> bytes;
    for (int i = 0; i + 1 < L.ncw; i += 2)
        bytes.push_back(uint8_t((slot[perm[i]] << 4) | slot[perm[i + 1]]));
    size_t clen = (size_t(bytes[0]) << 8) | bytes[1];
    if (clen + 4 > bytes.size()) throw std::runtime_error("bad length header");

    std::string out = lzwDecode(bytes.data() + 2, clen);
    if (crc16(out) != ((unsigned(bytes[2 + clen]) << 8) | bytes[3 + clen]))
        throw std::runtime_error("checksum mismatch – too much damage?");
    return out;
}

}  // namespace duo

// ---------- PCX I/O ----------
static void writePCX1(const std::string& f, const std::vector<uint8_t>& gray, int w, int h) {
    uint8_t hdr[128] = {0};
    int bpl = ((w + 15) / 16) * 2;
    auto le16 = [](uint8_t* p, int v) { p[0] = uint8_t(v & 0xFF); p[1] = uint8_t((v >> 8) & 0xFF); };
    hdr[0] = 10; hdr[1] = 5; hdr[2] = 1; hdr[3] = 1;                 // ZSoft, v3.0, RLE, 1 bpp
    le16(hdr + 8, w - 1); le16(hdr + 10, h - 1); le16(hdr + 12, 300); le16(hdr + 14, 300);
    hdr[19] = hdr[20] = hdr[21] = 255;                               // palette: 0 black, 1 white
    hdr[65] = 1; le16(hdr + 66, bpl); le16(hdr + 68, 1);
    std::ofstream o(f, std::ios::binary);
    if (!o) throw std::runtime_error("cannot write image");
    o.write((const char*)hdr, 128);
    std::vector<uint8_t> line(bpl);
    for (int y = 0; y < h; ++y) {
        std::fill(line.begin(), line.end(), 0xFF);
        for (int x = 0; x < w; ++x)
            if (gray[size_t(y) * w + x] < 128) line[x >> 3] &= uint8_t(~(0x80 >> (x & 7)));
        for (int i = 0; i < bpl;) {                                  // RLE
            int run = 1;
            while (i + run < bpl && run < 63 && line[i + run] == line[i]) ++run;
            if (run > 1 || line[i] >= 0xC0) o.put(char(0xC0 | run));
            o.put(char(line[i]));
            i += run;
        }
    }
}
static std::vector<uint8_t> readPCX(const std::string& f, int& w, int& h) {
    std::ifstream i(f, std::ios::binary);
    std::vector<uint8_t> file((std::istreambuf_iterator<char>(i)), {});
    if (file.size() < 128 || file[0] != 10 || file[2] != 1) throw std::runtime_error("not an RLE PCX file");
    auto rd16 = [&](int o) { return file[o] | (file[o + 1] << 8); };
    int bpp = file[3], planes = file[65], bpl = rd16(66);
    w = rd16(8) - rd16(4) + 1; h = rd16(10) - rd16(6) + 1;
    if (planes != 1 || (bpp != 1 && bpp != 8)) throw std::runtime_error("need 1-bit or 8-bit single-plane PCX");
    std::vector<uint8_t> pal(768);
    for (int k = 0; k < 256; ++k) pal[3 * k] = pal[3 * k + 1] = pal[3 * k + 2] = uint8_t(k);
    if (bpp == 8 && file.size() >= 128 + 769 && file[file.size() - 769] == 12)
        std::copy(file.end() - 768, file.end(), pal.begin());
    std::vector<uint8_t> raw;
    size_t need = size_t(bpl) * h, p = 128;
    while (raw.size() < need) {
        if (p >= file.size()) throw std::runtime_error("truncated PCX");
        int ch = file[p++], run = 1;
        if ((ch & 0xC0) == 0xC0) { run = ch & 0x3F; if (p >= file.size()) throw std::runtime_error("truncated PCX"); ch = file[p++]; }
        while (run-- && raw.size() < need) raw.push_back(uint8_t(ch));
    }
    std::vector<uint8_t> gray(size_t(w) * h);
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            const uint8_t* row = raw.data() + size_t(y) * bpl;
            int v;
            if (bpp == 1) v = ((row[x >> 3] >> (7 - (x & 7))) & 1) ? 255 : 0;
            else { int q = row[x]; v = (pal[3 * q] * 299 + pal[3 * q + 1] * 587 + pal[3 * q + 2] * 114) / 1000; }
            gray[size_t(y) * w + x] = uint8_t(v);
        }
    return gray;
}

int main(int argc, char** argv) {
    try {
        std::string cmd = argc > 1 ? argv[1] : "";
        if (cmd == "encode" && argc >= 4) {
            std::ifstream in(argv[2], std::ios::binary);
            std::string text((std::istreambuf_iterator<char>(in)), {});
            int nbx = argc > 5 ? std::atoi(argv[4]) : 8, nby = argc > 5 ? std::atoi(argv[5]) : 8;
            int cpx = argc > 6 ? std::atoi(argv[6]) : 8;
            duo::Geometry g;
            auto page = duo::encodePage(text, nbx, nby, g);
            // 2 white cells of margin all round, like the Python version
            int W = (g.W + 4) * cpx, H = (g.H + 4) * cpx;
            std::vector<uint8_t> px(size_t(W) * H, 255);
            for (int y = 0; y < H; ++y)
                for (int x = 0; x < W; ++x) {
                    int cy = y / cpx - 2, cx = x / cpx - 2;
                    if (cy >= 0 && cx >= 0 && cy < g.H && cx < g.W && page[size_t(cy) * g.W + cx]) px[size_t(y) * W + x] = 0;
                }
            writePCX1(argv[3], px, W, H);
            std::cout << "encoded " << text.size() << " bytes into " << nbx << "x" << nby
                      << " blocks, " << W << "x" << H << " px\n";
        } else if (cmd == "decode" && argc >= 4) {
            int w, h;
            auto img = readPCX(argv[2], w, h);
            std::string text = duo::decodePage(img, w, h);
            std::ofstream(argv[3], std::ios::binary) << text;
            std::cout << "decoded " << text.size() << " bytes\n";
        } else {
            std::cerr << "usage: duoscript encode <in.txt> <out.pcx> [nbx nby] [cellpx]\n"
                         "       duoscript decode <in.pcx> <out.txt>\n";
            return 1;
        }
    } catch (const std::exception& e) {
        std::cerr << "error: " << e.what() << "\n";
        return 2;
    }
    return 0;
}
