/* DuoScript reconstruction - encoder and decoder in C
 * See duoscript-reconstruction-spec.md for the format.
 *
 * Build:  gcc -O2 -std=c99 duoscript.c -o duoscript
 * Use:    duoscript encode <in.txt> <out.pcx> [nbx nby] [cellpx]
 *         duoscript decode <in.pcx> <out.txt>
 *
 * Text is compressed with 12-bit LZW and protected by a CRC-16. Images are PCX: the encoder writes
 * 1-bit monochrome at 300 dpi; the decoder reads 1-bit or 8-bit PCX.
 * In 8-bit images, dark pixels (below 64) are black, light ones (above 192)
 * white, and anything in between counts as an erasure (a hole or an
 * unreadable spot).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define BW 28           /* block width in cells */
#define BH 40           /* block height in cells */
#define F 12            /* corner square size in cells */
#define G 2             /* separator width: ruler + solid line */
#define X0 (F + 1)      /* solid top/left line */
#define Y0 (F + 1)
#define SEED 1992u

typedef struct { int y, x; } Cell;          /* row, column in the logical data area */
typedef struct { int nbx, nby, Hc, Wc, ncw; Cell (*pos)[7]; } Layout;
typedef struct { int Wd, Hd, W, H; } Geometry;

static void die(const char *msg) { fprintf(stderr, "error: %s\n", msg); exit(2); }
static void *xmalloc(size_t n) { void *p = calloc(n ? n : 1, 1); if (!p) die("out of memory"); return p; }

/* ---------- Hamming(7,4): [p1,p2,d1,p3,d2,d3,d4] ---------- */
static void hamming(int n, unsigned char cw[7]) {
    int d1 = (n >> 3) & 1, d2 = (n >> 2) & 1, d3 = (n >> 1) & 1, d4 = n & 1;
    cw[0] = d1 ^ d2 ^ d4; cw[1] = d1 ^ d3 ^ d4; cw[2] = d1;
    cw[3] = d2 ^ d3 ^ d4; cw[4] = d2; cw[5] = d3; cw[6] = d4;
}

/* ---------- slot layout (section 4 of the spec) ---------- */
static Layout layout(int nbx, int nby) {
    Layout L;
    int hy, hx, i, t, j, b, q, half, Q, n[4];
    int pa[4] = {0, 0, 0, 0}, pb[4] = {0, 0, 0, 0};
    Cell *quad[4], *A[4], *B[4];
    static const int order[4][2] = {{0, 0}, {0, 1}, {1, 0}, {1, 1}};   /* TL, TR, BL, BR */

    L.nbx = nbx; L.nby = nby; L.Hc = nby * BH; L.Wc = nbx * BW;
    hy = L.Hc / 2; hx = L.Wc / 2;
    for (i = 0; i < 4; i++) {
        int y0 = order[i][0] ? hy : 0, y1 = order[i][0] ? L.Hc : hy;
        int x0 = order[i][1] ? hx : 0, x1 = order[i][1] ? L.Wc : hx;
        int y, x, k = 0;
        quad[i] = xmalloc(sizeof(Cell) * (y1 - y0) * (x1 - x0));
        if (y1 - y0 >= x1 - x0) {                      /* row-major */
            for (y = y0; y < y1; y++) for (x = x0; x < x1; x++) { quad[i][k].y = y; quad[i][k].x = x; k++; }
        } else {                                       /* column-major */
            for (x = x0; x < x1; x++) for (y = y0; y < y1; y++) { quad[i][k].y = y; quad[i][k].x = x; k++; }
        }
        n[i] = k;
    }
    Q = n[0];
    for (i = 1; i < 4; i++) if (n[i] < Q) Q = n[i];
    half = Q / 2;
    for (i = 0; i < 4; i++) {
        int k = (i * half + 3) / 4;                    /* roll left by ceil(i*half/4) */
        A[i] = xmalloc(sizeof(Cell) * half);
        B[i] = xmalloc(sizeof(Cell) * half);
        for (t = 0; t < half; t++) {
            A[i][t] = quad[i][(t + k) % half];
            B[i][t] = quad[i][half + (t + k) % half];
        }
    }
    L.ncw = (8 * half) / 7 / 4 * 4;
    L.pos = xmalloc(sizeof(Cell[7]) * L.ncw);
    for (j = 0; j < L.ncw; j++) {
        for (b = 0; b < 6; b += 2) {
            int e = (j % 2 == 0) ? b : b + 1, o = (j % 2 == 0) ? b + 1 : b;   /* alternate halves */
            q = (j + b / 2) % 4;
            L.pos[j][e] = A[q][pa[q]++];
            L.pos[j][o] = B[q][pb[q]++];
        }
        q = (j + 3) % 4;
        L.pos[j][6] = (pa[q] <= pb[q]) ? A[q][pa[q]++] : B[q][pb[q]++];
    }
    for (i = 0; i < 4; i++) { free(quad[i]); free(A[i]); free(B[i]); }
    return L;
}

/* ---------- shuffle: Fisher-Yates driven by Borland C++'s rand() ---------- */
static int *permutation(int n) {
    int *p = xmalloc(sizeof(int) * n), i;
    unsigned long s = SEED;
    for (i = 0; i < n; i++) p[i] = i;
    for (i = n - 1; i > 0; i--) {
        int r, j, tmp;
        s = (s * 22695477ul + 1ul) & 0xFFFFFFFFul;
        r = (int)((s >> 16) & 0x7FFF);
        j = r % (i + 1);
        tmp = p[i]; p[i] = p[j]; p[j] = tmp;
    }
    return p;   /* data nibble i goes to slot p[i] */
}


/* ---------- LZW: 0-255 literals, 256 = END, new codes from 257, max 12 bits ----------
 * Width of the m-th code (m = 1, 2, ...): n = min(257 + m - 1, 4096) codes are
 * defined; width = max(9, bit length of n - 1). Bits are packed MSB first. */
static int lzw_width(long m) {
    long n = 257 + m - 1, w = 9;
    if (n > 4096) n = 4096;
    while ((1L << w) < n) w++;
    return (int)w;
}
typedef struct { unsigned char *buf; size_t len, cap; unsigned long acc; int nb; } BitOut;
static void put_byte(BitOut *o, unsigned char b) {
    if (o->len == o->cap) { o->cap = o->cap ? 2 * o->cap : 4096; o->buf = realloc(o->buf, o->cap); if (!o->buf) die("out of memory"); }
    o->buf[o->len++] = b;
}
static void put_bits(BitOut *o, int code, int w) {
    o->acc = (o->acc << w) | (unsigned long)code; o->nb += w;
    while (o->nb >= 8) { o->nb -= 8; put_byte(o, (unsigned char)((o->acc >> o->nb) & 0xFF)); }
    o->acc &= (1UL << o->nb) - 1;
}
static unsigned char *lzw_encode(const unsigned char *in, size_t len, size_t *outlen) {
    /* dictionary as (prefix code, byte) -> code, linear-probing hash */
    enum { HS = 8209 };
    static int hkey[HS], hval[HS];
    BitOut o = {0, 0, 0, 0, 0};
    long m = 0;
    int nxt = 257, w = -1, i;
    size_t k;
    for (i = 0; i < HS; i++) hkey[i] = -1;
    for (k = 0; k < len; k++) {
        int ch = in[k], key, h, found = -1;
        if (w < 0) { w = ch; continue; }
        key = (w << 8) | ch;
        for (h = (int)((unsigned)key % HS); hkey[h] != -1; h = (h + 1) % HS)
            if (hkey[h] == key) { found = hval[h]; break; }
        if (found >= 0) { w = found; continue; }
        put_bits(&o, w, lzw_width(++m));
        if (nxt < 4096) { hkey[h] = key; hval[h] = nxt++; }
        w = ch;
    }
    if (w >= 0) put_bits(&o, w, lzw_width(++m));
    put_bits(&o, 256, lzw_width(++m));
    if (o.nb) put_byte(&o, (unsigned char)((o.acc << (8 - o.nb)) & 0xFF));
    *outlen = o.len;
    return o.buf;
}
static unsigned char *lzw_decode(const unsigned char *in, size_t len, size_t *outlen) {
    static int prefix[4096];
    static unsigned char last[4096], first[4096];
    static unsigned char stack[4096];
    unsigned char *out = NULL;
    size_t olen = 0, ocap = 0, pos = 0;
    long m = 0;
    int nxt = 257, prev = -1, i;
    for (i = 0; i < 256; i++) { prefix[i] = -1; last[i] = (unsigned char)i; first[i] = (unsigned char)i; }
    for (;;) {
        int w = lzw_width(++m), code = 0, c, sp = 0;
        for (i = 0; i < w; i++, pos++) {
            int bit = (pos >> 3) < len ? (in[pos >> 3] >> (7 - (pos & 7))) & 1 : 0;
            code = (code << 1) | bit;
        }
        if (code == 256) break;
        if (code > nxt || (code == nxt && prev < 0) || (code == 256)) die("bad LZW data - too much damage?");
        if (code == nxt) {                       /* KwKwK case */
            if (nxt >= 4096) die("bad LZW data");
            prefix[nxt] = prev; last[nxt] = first[prev]; first[nxt] = first[prev];
        } else if (prev >= 0 && nxt < 4096) {
            prefix[nxt] = prev; last[nxt] = first[code]; first[nxt] = first[prev];
        }
        for (c = code; c >= 0; c = prefix[c]) stack[sp++] = last[c];
        if (olen + sp > ocap) { ocap = (olen + sp) * 2 + 4096; out = realloc(out, ocap); if (!out) die("out of memory"); }
        while (sp) out[olen++] = stack[--sp];
        if (prev >= 0 && nxt < 4096) nxt++;
        prev = code;
    }
    *outlen = olen;
    return out ? out : xmalloc(1);
}

/* ---------- CRC-16/CCITT-FALSE: polynomial 0x1021, start 0xFFFF ---------- */
static unsigned crc16(const unsigned char *p, size_t n) {
    unsigned crc = 0xFFFF;
    size_t i;
    int b;
    for (i = 0; i < n; i++) {
        crc ^= (unsigned)p[i] << 8;
        for (b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return crc;
}

/* ---------- geometry ---------- */
static Geometry geometry(int nbx, int nby) {
    Geometry g;
    g.Wd = nbx * BW + (nbx - 1) * G;
    g.Hd = nby * BH + (nby - 1) * G;
    g.W = X0 + 1 + g.Wd + F;
    g.H = Y0 + 1 + g.Hd + F;
    return g;
}
static Cell to_page(Cell c) {
    Cell p;
    p.y = Y0 + 1 + (c.y / BH) * (BH + G) + c.y % BH;
    p.x = X0 + 1 + (c.x / BW) * (BW + G) + c.x % BW;
    return p;
}

/* ---------- encode: returns page of cells, 1 = black ---------- */
static unsigned char *encode_page(const unsigned char *text, size_t len, int nbx, int nby, Geometry *g) {
    Layout L = layout(nbx, nby);
    size_t clen;
    unsigned char *comp = lzw_encode(text, len, &clen), *page, cw[7];
    int *nib, *perm, *slot, nn = 0, i, j, b, by, bx, r, c, R, C, k;

    if (clen > 0xFFFF) die("text too long for the length header");
    if ((long)(2 * (clen + 4)) > L.ncw) {
        fprintf(stderr, "error: text needs %lu bytes, code holds %d\n", (unsigned long)(clen + 4), L.ncw / 2);
        exit(2);
    }
    nib = xmalloc(sizeof(int) * L.ncw);
    nib[nn++] = (int)(clen >> 12) & 15; nib[nn++] = (int)(clen >> 8) & 15;
    nib[nn++] = (int)(clen >> 4) & 15;  nib[nn++] = (int)clen & 15;
    for (i = 0; i < (int)clen; i++) { nib[nn++] = comp[i] >> 4; nib[nn++] = comp[i] & 15; }
    {   /* checksum of the original text */
        unsigned crc = crc16(text, len);
        nib[nn++] = (int)(crc >> 12) & 15; nib[nn++] = (int)(crc >> 8) & 15;
        nib[nn++] = (int)(crc >> 4) & 15;  nib[nn++] = (int)crc & 15;
    }
    while (nn + 2 <= L.ncw) { nib[nn++] = 2; nib[nn++] = 0; }    /* pad with spaces */
    while (nn < L.ncw) nib[nn++] = 0;

    perm = permutation(L.ncw);
    slot = xmalloc(sizeof(int) * L.ncw);
    for (i = 0; i < L.ncw; i++) slot[perm[i]] = nib[i];

    *g = geometry(nbx, nby);
    page = xmalloc((size_t)g->W * g->H);
#define SET(rr, cc, v) (page[(size_t)(rr) * g->W + (cc)] = (unsigned char)(v))
    for (j = 0; j < L.ncw; j++) {
        hamming(slot[j], cw);
        for (b = 0; b < 7; b++) { Cell p = to_page(L.pos[j][b]); SET(p.y, p.x, cw[b]); }
    }
    for (by = 1; by < nby; by++) {                     /* inner separators */
        r = Y0 + 1 + by * (BH + G) - G;
        for (i = 0; i < g->Wd; i++) { SET(r, X0 + 1 + i, (i + 1) % 2); SET(r + 1, X0 + 1 + i, 1); }
    }
    for (bx = 1; bx < nbx; bx++) {
        c = X0 + 1 + bx * (BW + G) - G;
        for (i = 0; i < g->Hd; i++) { SET(Y0 + 1 + i, c, (i + 1) % 2); SET(Y0 + 1 + i, c + 1, 1); }
    }
    for (i = 0; i <= g->Wd; i++) { SET(Y0, X0 + i, 1); SET(Y0 - 1, X0 + i, (i + 1) % 2); }   /* top */
    for (i = 0; i <= g->Hd; i++) { SET(Y0 + i, X0, 1); SET(Y0 + i, X0 - 1, (i + 1) % 2); }   /* left */
    R = Y0 + 1 + g->Hd; C = X0 + 1 + g->Wd;
    {
        int corners[4][2];
        corners[0][0] = Y0 - F; corners[0][1] = X0 - F;
        corners[1][0] = Y0 - F; corners[1][1] = C;
        corners[2][0] = R;      corners[2][1] = X0 - F;
        corners[3][0] = R;      corners[3][1] = C;
        for (k = 0; k < 4; k++)
            for (r = 0; r < F; r++) for (c = 0; c < F; c++) SET(corners[k][0] + r, corners[k][1] + c, 1);
    }
#undef SET
    free(comp); free(nib); free(perm); free(slot); free(L.pos);
    return page;
}

/* ---------- decode ---------- */
static unsigned char *decode_page(const unsigned char *img, int w, int h, size_t *outlen) {
    int top = h, left = w, bottom = -1, right = -1, x, y, run = 0, k, j, b, n, i;
    int Wcells, Hcells, nbx, nby, *slot, *perm;
    double c, ox, oy;
    unsigned char CW[16][7], *bytes, *out;
    size_t clen, used;
    Layout L;

#define BLACK(yy, xx) (img[(size_t)(yy) * w + (xx)] < 64)
    for (y = 0; y < h; y++)
        for (x = 0; x < w; x++)
            if (BLACK(y, x)) {
                if (y < top) top = y;
                if (y > bottom) bottom = y;
                if (x < left) left = x;
                if (x > right) right = x;
            }
    if (bottom < 0) die("no code found");
    {   /* cell size from any surviving corner square (12 cells wide) */
        int probes[4][3];
        probes[0][0] = top;    probes[0][1] = left;  probes[0][2] = 1;
        probes[1][0] = top;    probes[1][1] = right; probes[1][2] = -1;
        probes[2][0] = bottom; probes[2][1] = left;  probes[2][2] = 1;
        probes[3][0] = bottom; probes[3][1] = right; probes[3][2] = -1;
        for (k = 0; k < 4 && run == 0; k++) {
            int py = probes[k][0], px = probes[k][1], d = probes[k][2];
            if (!BLACK(py, px)) continue;
            while (px + run * d >= 0 && px + run * d < w && BLACK(py, px + run * d)) run++;
        }
    }
    if (run == 0) die("no corner square found");
    c = run / (double)F;
    ox = left - (X0 - F) * c; oy = top - (Y0 - F) * c;
    Wcells = (int)((right - ox + 1) / c + 0.5);
    Hcells = (int)((bottom - oy + 1) / c + 0.5);
    nbx = (Wcells - (X0 + 1 + F) + G) / (BW + G);
    nby = (Hcells - (Y0 + 1 + F) + G) / (BH + G);
    if (nbx < 1 || nby < 1) die("could not determine code size");

    L = layout(nbx, nby);
    for (n = 0; n < 16; n++) hamming(n, CW[n]);
    slot = xmalloc(sizeof(int) * L.ncw);
    for (j = 0; j < L.ncw; j++) {
        int bits[7], best = 0, bestd = 99;
        for (b = 0; b < 7; b++) {                      /* 0 white, 1 black, 2 erased */
            Cell p = to_page(L.pos[j][b]);
            int px = (int)(ox + (p.x + 0.5) * c), py = (int)(oy + (p.y + 0.5) * c);
            if (px < 0 || py < 0 || px >= w || py >= h) bits[b] = 2;
            else {
                unsigned char v = img[(size_t)py * w + px];
                bits[b] = v < 64 ? 1 : (v > 192 ? 0 : 2);
            }
        }
        for (n = 0; n < 16; n++) {                     /* nearest codeword on readable bits */
            int d = 0;
            for (b = 0; b < 7; b++) if (bits[b] != 2 && bits[b] != CW[n][b]) d++;
            if (d < bestd) { bestd = d; best = n; }
        }
        slot[j] = best;
    }
#undef BLACK
    perm = permutation(L.ncw);
    bytes = xmalloc(L.ncw / 2);
    for (i = 0; i + 1 < L.ncw; i += 2) bytes[i / 2] = (unsigned char)((slot[perm[i]] << 4) | slot[perm[i + 1]]);
    clen = ((size_t)bytes[0] << 8) | bytes[1];
    if (clen + 4 > (size_t)(L.ncw / 2)) die("bad length header");
    out = lzw_decode(bytes + 2, clen, &used);
    if (crc16(out, used) != (((unsigned)bytes[2 + clen] << 8) | bytes[3 + clen]))
        die("checksum mismatch - too much damage?");
    free(slot); free(perm); free(bytes); free(L.pos);
    *outlen = used;
    return out;
}

/* ---------- PCX I/O ---------- */
static void le16(unsigned char *p, int v) { p[0] = (unsigned char)(v & 0xFF); p[1] = (unsigned char)((v >> 8) & 0xFF); }
static int rd16(const unsigned char *p) { return p[0] | (p[1] << 8); }

/* 1-bit monochrome PCX, 300 dpi, RLE; gray[] holds 0 (black) or 255 (white) */
static void write_pcx1(const char *fn, const unsigned char *gray, int w, int h) {
    unsigned char hdr[128], *line;
    int bpl = ((w + 15) / 16) * 2, y, x;
    FILE *f = fopen(fn, "wb");
    if (!f) die("cannot write image");
    memset(hdr, 0, sizeof hdr);
    hdr[0] = 10; hdr[1] = 5; hdr[2] = 1; hdr[3] = 1;          /* ZSoft, v3.0, RLE, 1 bpp */
    le16(hdr + 8, w - 1); le16(hdr + 10, h - 1);
    le16(hdr + 12, 300); le16(hdr + 14, 300);
    hdr[19] = 255; hdr[20] = 255; hdr[21] = 255;             /* palette: 0 black, 1 white */
    hdr[65] = 1; le16(hdr + 66, bpl); le16(hdr + 68, 1);
    fwrite(hdr, 1, sizeof hdr, f);
    line = xmalloc((size_t)bpl);
    for (y = 0; y < h; y++) {
        int i = 0;
        memset(line, 0xFF, (size_t)bpl);                      /* padding bits white */
        for (x = 0; x < w; x++)
            if (gray[(size_t)y * w + x] < 128) line[x >> 3] &= (unsigned char)~(0x80 >> (x & 7));
        while (i < bpl) {                                     /* RLE */
            int run = 1;
            while (i + run < bpl && run < 63 && line[i + run] == line[i]) run++;
            if (run > 1 || line[i] >= 0xC0) fputc(0xC0 | run, f);
            fputc(line[i], f);
            i += run;
        }
    }
    free(line);
    fclose(f);
}

/* reads 1-bit or 8-bit single-plane PCX into 8-bit gray */
static unsigned char *read_pcx(const char *fn, int *w, int *h) {
    unsigned char hdr[128], *raw, *gray, pal[768];
    int bpp, planes, bpl, y, x, i;
    long fsize;
    size_t rawlen, n = 0;
    FILE *f = fopen(fn, "rb");
    if (!f) die("cannot open image");
    if (fread(hdr, 1, 128, f) != 128 || hdr[0] != 10 || hdr[2] != 1) die("not an RLE PCX file");
    bpp = hdr[3]; planes = hdr[65]; bpl = rd16(hdr + 66);
    *w = rd16(hdr + 8) - rd16(hdr + 4) + 1;
    *h = rd16(hdr + 10) - rd16(hdr + 6) + 1;
    if (planes != 1 || (bpp != 1 && bpp != 8)) die("need 1-bit or 8-bit single-plane PCX");
    fseek(f, 0, SEEK_END); fsize = ftell(f); fseek(f, 128, SEEK_SET);
    for (i = 0; i < 256; i++) pal[3 * i] = pal[3 * i + 1] = pal[3 * i + 2] = (unsigned char)i;
    if (bpp == 8 && fsize >= 128 + 769) {                    /* 256-color palette at the end */
        long here = ftell(f);
        fseek(f, fsize - 769, SEEK_SET);
        if (fgetc(f) == 12 && fread(pal, 1, 768, f) != 768) die("bad PCX palette");
        fseek(f, here, SEEK_SET);
    }
    rawlen = (size_t)bpl * *h;
    raw = xmalloc(rawlen);
    while (n < rawlen) {
        int ch = fgetc(f), run = 1;
        if (ch == EOF) die("truncated PCX");
        if ((ch & 0xC0) == 0xC0) { run = ch & 0x3F; ch = fgetc(f); if (ch == EOF) die("truncated PCX"); }
        while (run-- && n < rawlen) raw[n++] = (unsigned char)ch;
    }
    fclose(f);
    gray = xmalloc((size_t)*w * *h);
    for (y = 0; y < *h; y++)
        for (x = 0; x < *w; x++) {
            const unsigned char *row = raw + (size_t)y * bpl;
            int v;
            if (bpp == 1) v = ((row[x >> 3] >> (7 - (x & 7))) & 1) ? 255 : 0;
            else { int p = row[x]; v = (pal[3 * p] * 299 + pal[3 * p + 1] * 587 + pal[3 * p + 2] * 114) / 1000; }
            gray[(size_t)y * *w + x] = (unsigned char)v;
        }
    free(raw);
    return gray;
}
static unsigned char *read_file(const char *fn, size_t *len) {
    FILE *f = fopen(fn, "rb");
    unsigned char *buf;
    long n;
    if (!f) die("cannot open text file");
    fseek(f, 0, SEEK_END); n = ftell(f); fseek(f, 0, SEEK_SET);
    buf = xmalloc((size_t)n);
    if (fread(buf, 1, (size_t)n, f) != (size_t)n) die("cannot read text file");
    fclose(f);
    *len = (size_t)n;
    return buf;
}

int main(int argc, char **argv) {
    if (argc >= 4 && strcmp(argv[1], "encode") == 0) {
        size_t len;
        unsigned char *text = read_file(argv[2], &len), *page, *px;
        int nbx = argc > 5 ? atoi(argv[4]) : 8, nby = argc > 5 ? atoi(argv[5]) : 8;
        int cpx = argc > 6 ? atoi(argv[6]) : 8, x, y, W, H;
        Geometry g;
        page = encode_page(text, len, nbx, nby, &g);
        /* 2 white cells of margin all round, like the Python version */
        W = (g.W + 4) * cpx; H = (g.H + 4) * cpx;
        px = xmalloc((size_t)W * H);
        for (y = 0; y < H; y++)
            for (x = 0; x < W; x++) {
                int cy = y / cpx - 2, cx = x / cpx - 2;
                int ink = cy >= 0 && cx >= 0 && cy < g.H && cx < g.W && page[(size_t)cy * g.W + cx];
                px[(size_t)y * W + x] = ink ? 0 : 255;
            }
        write_pcx1(argv[3], px, W, H);
        printf("encoded %lu bytes into %dx%d blocks, %dx%d px\n", (unsigned long)len, nbx, nby, W, H);
        free(text); free(page); free(px);
    } else if (argc >= 4 && strcmp(argv[1], "decode") == 0) {
        int w, h;
        size_t n;
        unsigned char *img = read_pcx(argv[2], &w, &h), *text = decode_page(img, w, h, &n);
        FILE *o = fopen(argv[3], "wb");
        if (!o) die("cannot write text file");
        fwrite(text, 1, n, o);
        fclose(o);
        printf("decoded %lu bytes\n", (unsigned long)n);
        free(img); free(text);
    } else {
        fprintf(stderr, "usage: duoscript encode <in.txt> <out.pcx> [nbx nby] [cellpx]\n"
                        "       duoscript decode <in.pcx> <out.txt>\n");
        return 1;
    }
    return 0;
}
