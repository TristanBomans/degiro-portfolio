// Text answers, compressed once and with an ETag of their contents: a client
// that already has the text gets a 304, and the same text is never
// compressed twice.
const crypto = require('crypto');
const zlib = require('zlib');

// Below this a compressed answer is not smaller on the wire.
const MIN_COMPRESS_BYTES = 700;
const FAST = 4;
const BEST = 11;

function brotliOptions(size, quality) {
  return {
    params: {
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size,
    },
  };
}

class TextBody {
  constructor(text, type) {
    this.type = type;
    this.plain = Buffer.isBuffer(text) ? text : Buffer.from(text);
    this.version = crypto.createHash('sha1').update(this.plain).digest('base64url').slice(0, 20);
    this.etag = `W/"${this.version}"`;
    this.br = null;
    this.gzip = null;
  }

  encoded(encoding) {
    if (encoding === 'br') {
      if (!this.br) this.br = zlib.brotliCompressSync(this.plain, brotliOptions(this.plain.length, FAST));
      return this.br;
    }
    if (!this.gzip) this.gzip = zlib.gzipSync(this.plain, { level: 6 });
    return this.gzip;
  }

  // For files that stay the same until the next release: the smallest form,
  // made off the main thread. Until it is there the fast one serves.
  compressBest() {
    if (this.plain.length < MIN_COMPRESS_BYTES) return;
    zlib.brotliCompress(this.plain, brotliOptions(this.plain.length, BEST), (err, out) => { if (!err) this.br = out; });
    zlib.gzip(this.plain, { level: 9 }, (err, out) => { if (!err) this.gzip = out; });
  }
}

function pickEncoding(req) {
  if (req.acceptsEncodings('br')) return 'br';
  if (req.acceptsEncodings('gzip')) return 'gzip';
  return null;
}

function sendText(req, res, body, cacheControl) {
  res.set({ 'Content-Type': body.type, 'Cache-Control': cacheControl, ETag: body.etag });
  res.vary('Accept-Encoding');
  if (req.fresh) return res.status(304).end();
  const encoding = body.plain.length >= MIN_COMPRESS_BYTES ? pickEncoding(req) : null;
  if (!encoding) return res.send(body.plain);
  res.set('Content-Encoding', encoding);
  return res.send(body.encoded(encoding));
}

module.exports = { TextBody, sendText };
