import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ======================== CRC32 & PNG Encoder ========================

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbPng(width: number, height: number, rgb: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter type None
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ======================== Artistic Procedural Renderer ========================

interface Palette {
  bg1: [number, number, number];
  bg2: [number, number, number];
  accent1: [number, number, number];
  accent2: [number, number, number];
  highlight: [number, number, number];
}

const PALETTES: Palette[] = [
  // Obsidian + Amber Gold + Ice Cyan (PrismForge Signature)
  { bg1: [9, 12, 18], bg2: [20, 28, 44], accent1: [229, 169, 60], accent2: [56, 189, 248], highlight: [254, 243, 199] },
  // Architectural Dawn Bronze + Slate
  { bg1: [16, 15, 20], bg2: [42, 34, 30], accent1: [245, 158, 11], accent2: [148, 163, 184], highlight: [255, 237, 213] },
  // Deep Ocean Cinema Teal + Coral
  { bg1: [6, 18, 28], bg2: [14, 48, 66], accent1: [34, 211, 238], accent2: [251, 146, 60], highlight: [224, 242, 254] },
  // Aurora Forest Emerald + Gold
  { bg1: [8, 20, 18], bg2: [16, 48, 42], accent1: [52, 211, 153], accent2: [250, 204, 21], highlight: [209, 250, 229] },
  // Crimson Studio Noir + Silver
  { bg1: [15, 10, 14], bg2: [46, 18, 28], accent1: [244, 63, 94], accent2: [251, 191, 36], highlight: [255, 228, 230] },
];

function selectPalette(prompt: string, seedHash: Buffer): Palette {
  const lower = prompt.toLowerCase();
  if (/建筑|工业|古铜|黄金|沙漠|落日|arch|gold|amber|desert|luxury/.test(lower)) return PALETTES[1];
  if (/海洋|冰雪|冰川|赛博|太空|ocean|ice|cyber|space|blue/.test(lower)) return PALETTES[2];
  if (/森林|极光|生态|翡翠|forest|aurora|green|nature/.test(lower)) return PALETTES[3];
  if (/电影|人像|霓虹|红|影棚|cinema|portrait|crimson|studio/.test(lower)) return PALETTES[4];
  return PALETTES[seedHash[0] % PALETTES.length];
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function renderArtworkRgb(
  width: number,
  height: number,
  prompt: string,
  style: string,
  seedIdx: number,
  phase = 0
): Uint8Array {
  const hash = crypto.createHash('sha256').update(`${prompt}|${style}|${seedIdx}`).digest();
  const pal = selectPalette(prompt, hash);

  const cx1 = 0.25 + (hash[1] / 255) * 0.5 + Math.sin(phase * Math.PI * 2) * 0.12;
  const cy1 = 0.25 + (hash[2] / 255) * 0.4 + Math.cos(phase * Math.PI * 2) * 0.08;
  const cx2 = 0.2 + (hash[3] / 255) * 0.6 - Math.sin(phase * Math.PI * 2) * 0.14;
  const cy2 = 0.35 + (hash[4] / 255) * 0.45 + Math.sin(phase * Math.PI * 2) * 0.06;
  const beamAngle = ((hash[5] / 255) * Math.PI * 0.6 + 0.3) + phase * 0.45;
  const cosA = Math.cos(beamAngle);
  const sinA = Math.sin(beamAngle);
  const horizonY = 0.68 + (hash[6] / 255) * 0.1;
  const prismCx = 0.5 + Math.sin(phase * Math.PI * 2) * 0.06;
  const prismCy = 0.48 + Math.cos(phase * Math.PI * 2) * 0.03;
  const prismScale = 0.24 + (hash[7] / 255) * 0.08;

  const rgb = new Uint8Array(width * height * 3);

  for (let y = 0; y < height; y++) {
    const ny = y / height;
    const invY = 1 - ny;

    for (let x = 0; x < width; x++) {
      const nx = x / width;

      // Base atmospheric gradient
      let r = pal.bg1[0] * invY + pal.bg2[0] * ny;
      let g = pal.bg1[1] * invY + pal.bg2[1] * ny;
      let b = pal.bg1[2] * invY + pal.bg2[2] * ny;

      // Volumetric orb 1
      const dx1 = (nx - cx1) * (width / height);
      const dy1 = ny - cy1;
      const glow1 = Math.exp(-(dx1 * dx1 + dy1 * dy1) * 5.2);
      r += pal.accent1[0] * glow1 * 0.72;
      g += pal.accent1[1] * glow1 * 0.72;
      b += pal.accent1[2] * glow1 * 0.72;

      // Volumetric orb 2
      const dx2 = (nx - cx2) * (width / height);
      const dy2 = ny - cy2;
      const glow2 = Math.exp(-(dx2 * dx2 + dy2 * dy2) * 6.5);
      r += pal.accent2[0] * glow2 * 0.65;
      g += pal.accent2[1] * glow2 * 0.65;
      b += pal.accent2[2] * glow2 * 0.65;

      // Diagonal prism light ray
      const rx = (nx - prismCx) * cosA - (ny - prismCy) * sinA;
      const ry = (nx - prismCx) * sinA + (ny - prismCy) * cosA;
      const ray = Math.exp(-Math.abs(ry) * 24) * Math.exp(-rx * rx * 2.2);
      r += pal.highlight[0] * ray * 0.55;
      g += pal.highlight[1] * ray * 0.55;
      b += pal.highlight[2] * ray * 0.55;

      // Geometric crystalline diamond / prism facet in center
      const px = (nx - prismCx) * (width / height);
      const py = ny - prismCy;
      const manhattan = Math.abs(px) * 1.15 + Math.abs(py);
      if (manhattan < prismScale) {
        const edge = Math.exp(-Math.abs(manhattan - prismScale * 0.92) * 55);
        const facet = px * 0.8 + py * 0.6 > 0 ? 1.18 : 0.86;
        const innerMix = 0.28 + 0.22 * (1 - manhattan / prismScale);
        r = r * (1 - innerMix) + (pal.accent1[0] * 0.55 + pal.accent2[0] * 0.45) * facet * innerMix + pal.highlight[0] * edge * 0.8;
        g = g * (1 - innerMix) + (pal.accent1[1] * 0.55 + pal.accent2[1] * 0.45) * facet * innerMix + pal.highlight[1] * edge * 0.8;
        b = b * (1 - innerMix) + (pal.accent1[2] * 0.55 + pal.accent2[2] * 0.45) * facet * innerMix + pal.highlight[2] * edge * 0.8;
      }

      // Architectural perspective horizon floor grid
      if (ny > horizonY) {
        const depth = (ny - horizonY) / (1 - horizonY);
        const gridZ = (1 / (depth + 0.08)) + phase * 4;
        const gridX = (nx - 0.5) / (depth + 0.12);
        const lineZ = Math.abs(gridZ - Math.round(gridZ)) < 0.06 ? 1 : 0;
        const lineX = Math.abs(gridX - Math.round(gridX)) < 0.035 ? 1 : 0;
        const gridGlow = (lineZ || lineX ? 1 : 0) * depth * 0.35;
        r += pal.accent2[0] * gridGlow;
        g += pal.accent2[1] * gridGlow;
        b += pal.accent2[2] * gridGlow;
      }

      // Subtle horizon shimmer
      const horizonGlow = Math.exp(-Math.abs(ny - horizonY) * 45) * 0.3;
      r += pal.accent1[0] * horizonGlow;
      g += pal.accent1[1] * horizonGlow;
      b += pal.accent1[2] * horizonGlow;

      // Vignette + deterministic micro film grain
      const vx = nx - 0.5;
      const vy = ny - 0.5;
      const vignette = 1 - (vx * vx + vy * vy) * 0.55;
      const grain = (((x * 374761393 + y * 668265263 + seedIdx * 1274126177) >>> 24) - 128) * 0.04;

      const idx = (y * width + x) * 3;
      rgb[idx] = clampByte(r * vignette + grain);
      rgb[idx + 1] = clampByte(g * vignette + grain);
      rgb[idx + 2] = clampByte(b * vignette + grain);
    }
  }

  return rgb;
}

// ======================== Pure-TS H.264 Baseline I_PCM MP4 Encoder ========================

class BitWriter {
  private bytes: number[] = [];
  private currByte = 0;
  private bitPos = 0;

  writeBit(bit: number): void {
    this.currByte = (this.currByte << 1) | (bit & 1);
    this.bitPos++;
    if (this.bitPos === 8) {
      this.bytes.push(this.currByte);
      this.currByte = 0;
      this.bitPos = 0;
    }
  }

  writeBits(val: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.writeBit((val >>> i) & 1);
    }
  }

  writeUE(val: number): void {
    const codeNum = val + 1;
    const bitLen = Math.floor(Math.log2(codeNum)) + 1;
    const leadingZeros = bitLen - 1;
    for (let i = 0; i < leadingZeros; i++) this.writeBit(0);
    this.writeBits(codeNum, bitLen);
  }

  writeSE(val: number): void {
    const codeNum = val <= 0 ? -2 * val : 2 * val - 1;
    this.writeUE(codeNum);
  }

  alignZero(): void {
    while (this.bitPos !== 0) {
      this.writeBit(0);
    }
  }

  writeByteAligned(byte: number): void {
    this.bytes.push(byte & 0xff);
  }

  writeRbspTrailingBits(): void {
    this.writeBit(1);
    this.alignZero();
  }

  toBuffer(): Buffer {
    if (this.bitPos !== 0) {
      this.alignZero();
    }
    return Buffer.from(this.bytes);
  }
}

function addEmulationPrevention(rbsp: Buffer): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < rbsp.length; i++) {
    const b = rbsp[i];
    if (zeros === 2 && b <= 3) {
      out.push(0x03);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

function buildH264Sps(mbWidth: number, mbHeight: number): Buffer {
  const bw = new BitWriter();
  bw.writeBits(66, 8); // profile_idc = Baseline
  bw.writeBits(0xc0, 8); // constraint_set0_flag=1, constraint_set1_flag=1
  bw.writeBits(30, 8); // level_idc = 3.0
  bw.writeUE(0); // seq_parameter_set_id
  bw.writeUE(0); // log2_max_frame_num_minus4
  bw.writeUE(2); // pic_order_cnt_type = 2
  bw.writeUE(0); // max_num_ref_frames = 0
  bw.writeBit(0); // gaps_in_frame_num_value_allowed_flag
  bw.writeUE(mbWidth - 1);
  bw.writeUE(mbHeight - 1);
  bw.writeBit(1); // frame_mbs_only_flag = 1
  bw.writeBit(1); // direct_8x8_inference_flag = 1
  bw.writeBit(0); // frame_cropping_flag = 0
  bw.writeBit(0); // vui_parameters_present_flag = 0
  bw.writeRbspTrailingBits();
  return Buffer.concat([Buffer.from([0x67]), addEmulationPrevention(bw.toBuffer())]);
}

function buildH264Pps(): Buffer {
  const bw = new BitWriter();
  bw.writeUE(0); // pic_parameter_set_id
  bw.writeUE(0); // seq_parameter_set_id
  bw.writeBit(0); // entropy_coding_mode_flag = 0 (CAVLC)
  bw.writeBit(0); // bottom_field_pic_order_in_frame_present_flag
  bw.writeUE(0); // num_slice_groups_minus1
  bw.writeUE(0); // num_ref_idx_l0_default_active_minus1
  bw.writeUE(0); // num_ref_idx_l1_default_active_minus1
  bw.writeBit(0); // weighted_pred_flag
  bw.writeBits(0, 2); // weighted_bipred_idc
  bw.writeSE(0); // pic_init_qp_minus26
  bw.writeSE(0); // pic_init_qs_minus26
  bw.writeSE(0); // chroma_qp_index_offset
  bw.writeBit(0); // deblocking_filter_control_present_flag
  bw.writeBit(0); // constrained_intra_pred_flag
  bw.writeBit(0); // redundant_pic_cnt_present_flag
  bw.writeRbspTrailingBits();
  return Buffer.concat([Buffer.from([0x68]), addEmulationPrevention(bw.toBuffer())]);
}

function rgbToYuv420Frame(
  width: number,
  height: number,
  rgb: Uint8Array
): { yPlane: Uint8Array; uPlane: Uint8Array; vPlane: Uint8Array } {
  const yPlane = new Uint8Array(width * height);
  const cw = width >> 1;
  const ch = height >> 1;
  const uPlane = new Uint8Array(cw * ch);
  const vPlane = new Uint8Array(cw * ch);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const r = rgb[idx];
      const g = rgb[idx + 1];
      const b = rgb[idx + 2];
      const Y = clampByte(16 + (65.738 * r + 129.057 * g + 25.064 * b) / 256);
      yPlane[y * width + x] = Y;
      if ((x & 1) === 0 && (y & 1) === 0) {
        const U = clampByte(128 + (-37.945 * r - 74.494 * g + 112.439 * b) / 256);
        const V = clampByte(128 + (112.439 * r - 94.154 * g - 18.285 * b) / 256);
        uPlane[(y >> 1) * cw + (x >> 1)] = U;
        vPlane[(y >> 1) * cw + (x >> 1)] = V;
      }
    }
  }
  return { yPlane, uPlane, vPlane };
}

function buildH264IdrIpcmNal(
  mbWidth: number,
  mbHeight: number,
  rgb: Uint8Array,
  idrPicId: number
): Buffer {
  const width = mbWidth * 16;
  const height = mbHeight * 16;
  const cw = width >> 1;
  const { yPlane, uPlane, vPlane } = rgbToYuv420Frame(width, height, rgb);

  const bw = new BitWriter();
  bw.writeUE(0); // first_mb_in_slice
  bw.writeUE(7); // slice_type = 7 (I slice)
  bw.writeUE(0); // pic_parameter_set_id
  bw.writeBits(0, 4); // frame_num = 0 for IDR
  bw.writeUE(idrPicId & 1); // idr_pic_id
  bw.writeBit(0); // no_output_of_prior_pics_flag
  bw.writeBit(0); // long_term_reference_flag
  bw.writeSE(0); // slice_qp_delta

  for (let mby = 0; mby < mbHeight; mby++) {
    for (let mbx = 0; mbx < mbWidth; mbx++) {
      bw.writeUE(25); // I_PCM
      bw.alignZero();

      // 16x16 Luma
      for (let py = 0; py < 16; py++) {
        const rowStart = (mby * 16 + py) * width + mbx * 16;
        for (let px = 0; px < 16; px++) {
          bw.writeByteAligned(yPlane[rowStart + px]);
        }
      }
      // 8x8 Cb
      for (let py = 0; py < 8; py++) {
        const rowStart = (mby * 8 + py) * cw + mbx * 8;
        for (let px = 0; px < 8; px++) {
          bw.writeByteAligned(uPlane[rowStart + px]);
        }
      }
      // 8x8 Cr
      for (let py = 0; py < 8; py++) {
        const rowStart = (mby * 8 + py) * cw + mbx * 8;
        for (let px = 0; px < 8; px++) {
          bw.writeByteAligned(vPlane[rowStart + px]);
        }
      }
    }
  }

  bw.writeRbspTrailingBits();
  return Buffer.concat([Buffer.from([0x65]), addEmulationPrevention(bw.toBuffer())]);
}

function mp4Box(type: string, ...payloads: Buffer[]): Buffer {
  const body = Buffer.concat(payloads);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0, 0);
  return b;
}

function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v & 0xffff, 0);
  return b;
}

function encodeH264Mp4(
  width: number,
  height: number,
  sps: Buffer,
  pps: Buffer,
  idrNals: Buffer[],
  durationSeconds: number
): Buffer {
  const timescale = 1000;
  const totalDurationMs = Math.max(1000, Math.round(durationSeconds * timescale));
  const frameCount = idrNals.length;
  const sampleDuration = Math.max(1, Math.round(totalDurationMs / frameCount));
  const actualDuration = sampleDuration * frameCount;

  // Each sample in mdat = 4-byte length + IDR NAL
  const sampleBuffers = idrNals.map((nal) => Buffer.concat([u32(nal.length), nal]));
  const sampleSizes = sampleBuffers.map((b) => b.length);
  const mdatBody = Buffer.concat(sampleBuffers);

  const ftyp = mp4Box(
    'ftyp',
    Buffer.from('isom', 'ascii'),
    u32(512),
    Buffer.from('isomiso2avc1mp41', 'ascii')
  );

  // mvhd (version 0)
  const mvhd = mp4Box(
    'mvhd',
    u32(0), // version + flags
    u32(0), // creation_time
    u32(0), // modification_time
    u32(timescale),
    u32(actualDuration),
    u32(0x00010000), // rate 1.0
    u16(0x0100), // volume 1.0
    Buffer.alloc(10),
    // Unity matrix (9 * 4 bytes)
    u32(0x00010000), u32(0), u32(0),
    u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    Buffer.alloc(24),
    u32(2) // next_track_ID
  );

  // tkhd (version 0, flags=3 enabled+in_movie)
  const tkhd = mp4Box(
    'tkhd',
    u32(0x00000003),
    u32(0),
    u32(0),
    u32(1), // track_ID
    u32(0),
    u32(actualDuration),
    Buffer.alloc(8),
    u16(0), u16(0), u16(0), u16(0),
    u32(0x00010000), u32(0), u32(0),
    u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
    u32(width << 16),
    u32(height << 16)
  );

  const mdhd = mp4Box(
    'mdhd',
    u32(0),
    u32(0),
    u32(0),
    u32(timescale),
    u32(actualDuration),
    u16(0x55c4), // language und
    u16(0)
  );

  const hdlr = mp4Box(
    'hdlr',
    u32(0),
    u32(0),
    Buffer.from('vide', 'ascii'),
    Buffer.alloc(12),
    Buffer.from('PrismForge Video\0', 'ascii')
  );

  const vmhd = mp4Box('vmhd', u32(0x00000001), Buffer.alloc(8));
  const urlBox = mp4Box('url ', u32(0x00000001));
  const dref = mp4Box('dref', u32(0), u32(1), urlBox);
  const dinf = mp4Box('dinf', dref);

  const avcC = mp4Box(
    'avcC',
    Buffer.from([
      1, // configurationVersion
      sps[1], // AVCProfileIndication
      sps[2], // profile_compatibility
      sps[3], // AVCLevelIndication
      0xff, // lengthSizeMinusOne = 3 (4-byte length)
      0xe1, // numOfSequenceParameterSets = 1
    ]),
    u16(sps.length),
    sps,
    Buffer.from([1]), // numOfPictureParameterSets = 1
    u16(pps.length),
    pps
  );

  const avc1 = mp4Box(
    'avc1',
    Buffer.alloc(6),
    u16(1), // data_reference_index
    Buffer.alloc(16),
    u16(width),
    u16(height),
    u32(0x00480000), // horizresolution 72dpi
    u32(0x00480000), // vertresolution 72dpi
    u32(0),
    u16(1), // frame_count
    Buffer.alloc(32), // compressorname
    u16(0x0018), // depth 24
    u16(0xffff), // pre_defined -1
    avcC
  );

  const stsd = mp4Box('stsd', u32(0), u32(1), avc1);
  const stts = mp4Box('stts', u32(0), u32(1), u32(frameCount), u32(sampleDuration));
  const stssEntries = Buffer.concat(Array.from({ length: frameCount }, (_, i) => u32(i + 1)));
  const stss = mp4Box('stss', u32(0), u32(frameCount), stssEntries);
  const stsc = mp4Box('stsc', u32(0), u32(1), u32(1), u32(frameCount), u32(1));
  const stszEntries = Buffer.concat(sampleSizes.map((s) => u32(s)));
  const stsz = mp4Box('stsz', u32(0), u32(0), u32(frameCount), stszEntries);

  const buildMoov = (chunkOffset: number): Buffer => {
    const stco = mp4Box('stco', u32(0), u32(1), u32(chunkOffset));
    const stbl = mp4Box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const minf = mp4Box('minf', vmhd, dinf, stbl);
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);
    const trak = mp4Box('trak', tkhd, mdia);
    return mp4Box('moov', mvhd, trak);
  };

  // First pass to compute exact moov length so mdat chunk offset is accurate
  const moovDry = buildMoov(0);
  const mdatDataOffset = ftyp.length + moovDry.length + 8;
  const moov = buildMoov(mdatDataOffset);
  const mdat = mp4Box('mdat', mdatBody);

  return Buffer.concat([ftyp, moov, mdat]);
}

// ======================== Public Generator API ========================

export interface GeneratedImageArtifact {
  index: number;
  filename: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface GeneratedVideoArtifact {
  videoFilename: string;
  posterFilename: string;
  width: number;
  height: number;
  durationSeconds: number;
  sizeBytes: number;
}

export function generateBuiltinImages(params: {
  mediaDir: string;
  jobId: string;
  outputDir?: string;
  prompt: string;
  style: string;
  resolution: string;
  count: number;
}): GeneratedImageArtifact[] {
  const jobDir = params.outputDir ?? path.join(params.mediaDir, params.jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  // Render crisp 512x512 high-aesthetic PNG (fast & sharp for preview and download)
  const renderSize = params.resolution === '2048x2048' ? 640 : 512;
  const results: GeneratedImageArtifact[] = [];

  for (let i = 0; i < params.count; i++) {
    const filename = `image_${i + 1}.png`;
    const rgb = renderArtworkRgb(renderSize, renderSize, params.prompt, params.style, i + 1, i * 0.17);
    const pngBuf = encodeRgbPng(renderSize, renderSize, rgb);
    fs.writeFileSync(path.join(jobDir, filename), pngBuf);
    results.push({
      index: i,
      filename,
      width: renderSize,
      height: renderSize,
      sizeBytes: pngBuf.length,
    });
  }

  return results;
}

export function generateBuiltinVideo(params: {
  mediaDir: string;
  jobId: string;
  outputDir?: string;
  prompt: string;
  style: string;
  resolution: string;
  durationSeconds: number;
}): GeneratedVideoArtifact {
  const jobDir = params.outputDir ?? path.join(params.mediaDir, params.jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  // High-res PNG poster (480x270 16:9)
  const posterW = 480;
  const posterH = 270;
  const posterRgb = renderArtworkRgb(posterW, posterH, params.prompt, params.style, 7, 0.25);
  const posterPng = encodeRgbPng(posterW, posterH, posterRgb);
  const posterFilename = 'poster.png';
  fs.writeFileSync(path.join(jobDir, posterFilename), posterPng);

  // Real playable H.264 Baseline MP4 (192x112, 12x7 macroblocks, smooth animated motion)
  const mbW = 12;
  const mbH = 7;
  const vidW = mbW * 16;
  const vidH = mbH * 16;
  const sps = buildH264Sps(mbW, mbH);
  const pps = buildH264Pps();

  // Keep frame count compact & fast while matching exact durationSeconds in MP4 timing
  const fps = params.durationSeconds <= 8 ? 4 : params.durationSeconds <= 16 ? 3 : 2;
  const totalFrames = Math.max(4, Math.min(48, params.durationSeconds * fps));

  const idrNals: Buffer[] = [];
  for (let f = 0; f < totalFrames; f++) {
    const phase = f / totalFrames;
    const frameRgb = renderArtworkRgb(vidW, vidH, params.prompt, params.style, 7, phase);
    idrNals.push(buildH264IdrIpcmNal(mbW, mbH, frameRgb, f));
  }

  const mp4Buf = encodeH264Mp4(vidW, vidH, sps, pps, idrNals, params.durationSeconds);
  const videoFilename = 'video.mp4';
  fs.writeFileSync(path.join(jobDir, videoFilename), mp4Buf);

  return {
    videoFilename,
    posterFilename,
    width: vidW,
    height: vidH,
    durationSeconds: params.durationSeconds,
    sizeBytes: mp4Buf.length,
  };
}
