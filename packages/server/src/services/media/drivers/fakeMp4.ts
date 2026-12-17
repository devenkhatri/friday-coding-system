// A tiny, valid H.264 MP4 of one flat colour, written with no encoder and no
// dependency, for the Fake driver (docs/video-plan.md, Sub-project 4). The
// first frame is an IDR picture of I_PCM macroblocks (raw samples, so nothing
// has to be transformed or entropy coded), and every later frame is a P picture
// that skips every macroblock - a few bytes each, so a clip of any length stays
// small while still playing for exactly as long as it was asked to.

class BitWriter {
  private bytes: number[] = [];
  private cur = 0;
  private n = 0;

  bit(b: number): void {
    this.cur = (this.cur << 1) | (b & 1);
    this.n++;
    if (this.n === 8) {
      this.bytes.push(this.cur);
      this.cur = 0;
      this.n = 0;
    }
  }

  bits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.bit((value >>> i) & 1);
  }

  // Unsigned Exp-Golomb.
  ue(value: number): void {
    const v = value + 1;
    const len = Math.floor(Math.log2(v));
    this.bits(0, len);
    this.bits(v, len + 1);
  }

  // Signed Exp-Golomb.
  se(value: number): void {
    this.ue(value <= 0 ? -2 * value : 2 * value - 1);
  }

  alignZero(): void {
    while (this.n !== 0) this.bit(0);
  }

  byte(value: number): void {
    this.bits(value & 0xff, 8);
  }

  // rbsp_trailing_bits: a stop bit, then zeros to the byte boundary.
  trailing(): Buffer {
    this.bit(1);
    this.alignZero();
    return Buffer.from(this.bytes);
  }
}

// A NAL unit's header byte plus its payload with emulation prevention: a 0x03
// goes in after any two zero bytes that a byte of 0-3 would otherwise follow.
function nal(header: number, rbsp: Buffer): Buffer {
  const out: number[] = [header];
  let zeros = 0;
  for (const b of rbsp) {
    if (zeros >= 2 && b <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

const LOG2_MAX_FRAME_NUM = 16;
const PROFILE_BASELINE = 66;
const CONSTRAINTS = 0xc0; // constrained baseline
const LEVEL = 30;

interface Geometry {
  width: number;
  height: number;
  mbsWide: number;
  mbsHigh: number;
}

function geometry(width: number, height: number): Geometry {
  return { width, height, mbsWide: Math.ceil(width / 16), mbsHigh: Math.ceil(height / 16) };
}

function sps(g: Geometry): Buffer {
  const w = new BitWriter();
  w.byte(PROFILE_BASELINE);
  w.byte(CONSTRAINTS);
  w.byte(LEVEL);
  w.ue(0); // seq_parameter_set_id
  w.ue(LOG2_MAX_FRAME_NUM - 4);
  w.ue(2); // pic_order_cnt_type: order follows frame_num, no B frames
  w.ue(1); // max_num_ref_frames
  w.bit(0); // gaps_in_frame_num_value_allowed_flag
  w.ue(g.mbsWide - 1);
  w.ue(g.mbsHigh - 1);
  w.bit(1); // frame_mbs_only_flag
  w.bit(1); // direct_8x8_inference_flag
  const cropRight = g.mbsWide * 16 - g.width;
  const cropBottom = g.mbsHigh * 16 - g.height;
  const crop = cropRight > 0 || cropBottom > 0;
  w.bit(crop ? 1 : 0);
  if (crop) {
    // In units of two luma samples for 4:2:0.
    w.ue(0);
    w.ue(cropRight / 2);
    w.ue(0);
    w.ue(cropBottom / 2);
  }
  w.bit(0); // vui_parameters_present_flag
  return nal(0x67, w.trailing());
}

function pps(): Buffer {
  const w = new BitWriter();
  w.ue(0); // pic_parameter_set_id
  w.ue(0); // seq_parameter_set_id
  w.bit(0); // entropy_coding_mode_flag: CAVLC
  w.bit(0); // bottom_field_pic_order_in_frame_present_flag
  w.ue(0); // num_slice_groups_minus1
  w.ue(0); // num_ref_idx_l0_default_active_minus1
  w.ue(0); // num_ref_idx_l1_default_active_minus1
  w.bit(0); // weighted_pred_flag
  w.bits(0, 2); // weighted_bipred_idc
  w.se(0); // pic_init_qp_minus26
  w.se(0); // pic_init_qs_minus26
  w.se(0); // chroma_qp_index_offset
  w.bit(0); // deblocking_filter_control_present_flag
  w.bit(0); // constrained_intra_pred_flag
  w.bit(0); // redundant_pic_cnt_present_flag
  return nal(0x68, w.trailing());
}

// The one keyframe: every macroblock is I_PCM, carrying its samples verbatim.
function idrSlice(g: Geometry, yuv: [number, number, number]): Buffer {
  const w = new BitWriter();
  w.ue(0); // first_mb_in_slice
  w.ue(7); // slice_type: I, and every slice of the picture is I
  w.ue(0); // pic_parameter_set_id
  w.bits(0, LOG2_MAX_FRAME_NUM); // frame_num
  w.ue(0); // idr_pic_id
  w.bit(0); // no_output_of_prior_pics_flag
  w.bit(0); // long_term_reference_flag
  w.se(0); // slice_qp_delta
  const [y, cb, cr] = yuv;
  for (let mb = 0; mb < g.mbsWide * g.mbsHigh; mb++) {
    w.ue(25); // mb_type: I_PCM
    w.alignZero();
    for (let i = 0; i < 256; i++) w.byte(y);
    for (let i = 0; i < 64; i++) w.byte(cb);
    for (let i = 0; i < 64; i++) w.byte(cr);
  }
  return nal(0x65, w.trailing());
}

// Every later frame: a reference P picture that skips every macroblock.
function skipSlice(g: Geometry, frameNum: number): Buffer {
  const w = new BitWriter();
  w.ue(0); // first_mb_in_slice
  w.ue(5); // slice_type: P, and every slice of the picture is P
  w.ue(0); // pic_parameter_set_id
  w.bits(frameNum % (1 << LOG2_MAX_FRAME_NUM), LOG2_MAX_FRAME_NUM);
  w.bit(0); // num_ref_idx_active_override_flag
  w.bit(0); // ref_pic_list_modification_flag_l0
  w.bit(0); // adaptive_ref_pic_marking_mode_flag
  w.se(0); // slice_qp_delta
  w.ue(g.mbsWide * g.mbsHigh); // mb_skip_run: all of them
  return nal(0x41, w.trailing());
}

// ---------- the ISO base media container ----------

function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}

function u8(...v: number[]): Buffer {
  return Buffer.from(v);
}

function u16(...v: number[]): Buffer {
  const b = Buffer.alloc(v.length * 2);
  v.forEach((x, i) => b.writeUInt16BE(x & 0xffff, i * 2));
  return b;
}

function u32(...v: number[]): Buffer {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4));
  return b;
}

// A full box: version and flags, then the body.
function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  return box(type, u32(((version & 0xff) << 24) | (flags & 0xffffff)), ...parts);
}

const MATRIX = u32(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000);

function moov(g: Geometry, spsNal: Buffer, ppsNal: Buffer, sizes: number[], frameMs: number, offset: number): Buffer {
  const durationMs = sizes.length * frameMs;
  const mvhd = fullBox(
    'mvhd',
    0,
    0,
    u32(0, 0, 1000, durationMs, 0x00010000),
    u16(0x0100, 0),
    u32(0, 0),
    MATRIX,
    u32(0, 0, 0, 0, 0, 0),
    u32(2),
  );
  const tkhd = fullBox(
    'tkhd',
    0,
    3,
    u32(0, 0, 1, 0, durationMs, 0, 0),
    u16(0, 0, 0, 0),
    MATRIX,
    u32(g.width << 16, g.height << 16),
  );
  const mdhd = fullBox('mdhd', 0, 0, u32(0, 0, 1000, durationMs), u16(0x55c4, 0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), Buffer.from('vide', 'latin1'), u32(0, 0, 0), Buffer.from('Fake\0'));
  const avcC = box(
    'avcC',
    u8(1, PROFILE_BASELINE, CONSTRAINTS, LEVEL, 0xff, 0xe1),
    u16(spsNal.length),
    spsNal,
    u8(1),
    u16(ppsNal.length),
    ppsNal,
  );
  const avc1 = box(
    'avc1',
    Buffer.alloc(6),
    u16(1, 0, 0),
    u32(0, 0, 0),
    u16(g.width, g.height),
    u32(0x00480000, 0x00480000, 0),
    u16(1),
    Buffer.alloc(32),
    u16(0x0018, 0xffff),
    avcC,
  );
  const stbl = box(
    'stbl',
    fullBox('stsd', 0, 0, u32(1), avc1),
    fullBox('stts', 0, 0, u32(1, sizes.length, frameMs)),
    fullBox('stss', 0, 0, u32(1, 1)),
    fullBox('stsc', 0, 0, u32(1, 1, sizes.length, 1)),
    fullBox('stsz', 0, 0, u32(0, sizes.length, ...sizes)),
    fullBox('stco', 0, 0, u32(1, offset)),
  );
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const minf = box('minf', fullBox('vmhd', 0, 1, u16(0, 0, 0, 0)), dinf, stbl);
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, minf));
  return box('moov', mvhd, trak);
}

function lengthPrefixed(n: Buffer): Buffer {
  return Buffer.concat([u32(n.length), n]);
}

// RGB to limited-range BT.601 YCbCr, kept off 0 and 255.
function toYuv([r, g, b]: [number, number, number]): [number, number, number] {
  const clamp = (v: number) => Math.min(254, Math.max(1, Math.round(v)));
  return [
    clamp(16 + 0.257 * r + 0.504 * g + 0.098 * b),
    clamp(128 - 0.148 * r - 0.291 * g + 0.439 * b),
    clamp(128 + 0.439 * r - 0.368 * g - 0.071 * b),
  ];
}

export const FAKE_MP4_FPS = 10;

// width and height must be even; seconds is rounded to whole frames.
export function fakeMp4(width: number, height: number, seconds: number, rgb: [number, number, number]): Buffer {
  const g = geometry(width, height);
  const frames = Math.max(1, Math.round(seconds * FAKE_MP4_FPS));
  const frameMs = 1000 / FAKE_MP4_FPS;
  const spsNal = sps(g);
  const ppsNal = pps();
  const samples = [lengthPrefixed(idrSlice(g, toYuv(rgb)))];
  for (let i = 1; i < frames; i++) samples.push(lengthPrefixed(skipSlice(g, i)));
  const sizes = samples.map(s => s.length);
  const ftyp = box('ftyp', Buffer.from('isom', 'latin1'), u32(512), Buffer.from('isomiso2avc1mp41', 'latin1'));
  // moov goes first (a "fast start" file); its size does not depend on the
  // offset it records, so it is built once to measure and once for real.
  const probe = moov(g, spsNal, ppsNal, sizes, frameMs, 0);
  const offset = ftyp.length + probe.length + 8;
  return Buffer.concat([ftyp, moov(g, spsNal, ppsNal, sizes, frameMs, offset), box('mdat', ...samples)]);
}
