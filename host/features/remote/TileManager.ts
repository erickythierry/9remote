import fs from "fs";
import path from "path";
import sharp from "sharp";
import { execSync } from "child_process";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { REMOTE_CONFIG, type AdaptiveTier } from "./REMOTE_CONFIG.js";
import * as capture from "./adapters/captureAdapter.js";
import { encodeJpeg, bgraToRgbaInPlace } from "./adapters/encoderAdapter.js";
import { getGpuResize, resizeTile, resizeTilesBatch } from "./adapters/gpuResize.js";
import { getVImageResize, resizeTileVImage } from "./adapters/vImageResize.js";
import { FrameMetrics } from "./metrics.js";
import { remoteLog } from "./utils/remoteLog.js";
import type { Monitor } from "node-screenshots";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireCjs = createRequire(import.meta.url);

// Map with bounded concurrency, preserving order; slotId (0..limit-1) is stable per worker.
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, idx: number, slotId: number) => Promise<R>
): Promise<R[]> {
  const ret = new Array<R>(items.length);
  let i = 0;
  const width = Math.min(limit, items.length);
  const workers = Array.from({ length: width }, async (_, slotId) => {
    while (i < items.length) {
      const idx = i++;
      ret[idx] = await fn(items[idx], idx, slotId);
    }
  });
  await Promise.all(workers);
  return ret;
}

export interface TilePosition {
  row: number;
  col: number;
}

export interface ExtractedTile {
  buffer: Buffer;
  width: number;
  height: number;
  channels: number;
  tileIndex: number;
  x: number;
  y: number;
}

export interface PreResizedTile {
  buffer: Buffer;
  width: number;
  height: number;
  srcWidth: number;
  srcHeight: number;
}

export interface ProcessedTile {
  type: string;
  tileIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  imageBuffer: Buffer;
  hash: number;
  timestamp: number;
  frameCount: number;
  fullRefresh?: boolean;
}

export interface FocusStats {
  frames: number;
  scanned: number;
  changed: number;
  bytes: number;
}

export interface ResizeStats {
  frames: number;
  tiles: number;
  gpuBatch: number;
  gpu: number;
  vImage: number;
  sharp: number;
  fallbacks: number;
  batchMs: number;
  procMs: number;
}

export interface FocusRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Profile {
  outputScale?: number;
  jpegQuality?: number;
  minEffective?: number;
  [key: string]: any;
}

export interface ScreenDimensions {
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  tileCount: number;
  scaleFactor: number;
  originalWidth: number;
  originalHeight: number;
}

export class TileManager {
  robot: any;
  metrics: FrameMetrics;
  tileSize: number;
  lastTileChecksums: Map<number, number>;
  screenWidth: number;
  screenHeight: number;
  tilesPerRow: number;
  tilesPerColumn: number;
  totalTiles: number;
  frameCount: number;
  tempDir: string;
  changeThreshold: number;
  scaledWidth: number;
  scaledHeight: number;
  isProcessing: boolean;
  sharedScreenCache: capture.CaptureResult | null;
  lastCaptureTime: number;
  CACHE_TTL: number;
  dpiScale: number;
  captureWidth: number;
  captureHeight: number;
  scaleFactor: number;
  compressionQuality: number;
  activeTileSet: Set<number> | null;
  focusStats: FocusStats;

  _scratchExtract: Buffer[];
  _scratchSwap: Buffer[];
  _scratchPack: Buffer[];
  _scratchPackOut: Buffer[];
  _prefetchCapture: Promise<capture.CaptureResult> | null;
  _monitor: Monitor | null;
  _resizeStats?: ResizeStats;
  _currentTier?: Profile | AdaptiveTier | null;
  _traceFrames?: number;
  lastDimErrorAt?: number;

  constructor(robot: any, opts: { monitor?: Monitor | null } = {}) {
    this.robot = robot;
    this.metrics = new FrameMetrics();
    this.tileSize = REMOTE_CONFIG.pipeline.tileSize;
    this.lastTileChecksums = new Map();
    this.screenWidth = 0;
    this.screenHeight = 0;
    this.tilesPerRow = 0;
    this.tilesPerColumn = 0;
    this.totalTiles = 0;
    this.frameCount = 0;
    this.tempDir = path.join(__dirname, "../../temp");
    this.changeThreshold = 1;
    this.scaledWidth = 0;
    this.scaledHeight = 0;
    this.isProcessing = false;
    this.sharedScreenCache = null;
    this.lastCaptureTime = 0;
    this.CACHE_TTL = 100;
    this.dpiScale = 1;
    this.captureWidth = 0;
    this.captureHeight = 0;
    // Output scale applied post-capture (downscale before tiling). 1 = native.
    this.scaleFactor = REMOTE_CONFIG.pipeline.outputScale || 1;
    this.compressionQuality = REMOTE_CONFIG.pipeline.jpegQuality;
    // Focus region: Set<tileIndex> of active tiles, null = all tiles (full screen)
    this.activeTileSet = null;
    this.focusStats = { frames: 0, scanned: 0, changed: 0, bytes: 0 };

    this._scratchExtract = [];
    this._scratchSwap = [];
    this._scratchPack = [];
    this._scratchPackOut = [];
    this._prefetchCapture = null;

    // When monitor is supplied, capture uses native physical pixels directly.
    this._monitor = opts.monitor ?? null;

    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }

    capture.initCapture(robot);
    if (this._monitor) {
      this._initFromMonitor(this._monitor);
    } else {
      this.initializeScreenDimensions();
    }
  }

  // Darwin monitor dims are points while captureImage() returns pixels (scaled by scaleFactor).
  _initFromMonitor(mon: Monitor): void {
    this.screenWidth = mon.width();
    this.screenHeight = mon.height();
    this.dpiScale = process.platform === "darwin" ? (mon.scaleFactor() || 1) : 1;
    this.captureWidth = Math.round(this.screenWidth * this.dpiScale);
    this.captureHeight = Math.round(this.screenHeight * this.dpiScale);
    this._applyTileGeometry();
  }

  setMonitor(mon: Monitor | null): void {
    if (!mon) return;
    this._monitor = mon;
    this._initFromMonitor(mon);
    this.lastTileChecksums.clear();
    this.sharedScreenCache = null;
    this.lastCaptureTime = 0;
    this._prefetchCapture = null;
    this._scratchExtract = [];
    this._scratchSwap = [];
    this._scratchPack = [];
    this._scratchPackOut = [];
    this.activeTileSet = null;
  }

  _applyTileGeometry(): void {
    this.tileSize = REMOTE_CONFIG.pipeline.tileSize;
    this.scaledWidth = this.captureWidth;
    this.scaledHeight = this.captureHeight;
    this.tilesPerRow = Math.ceil(this.scaledWidth / this.tileSize);
    this.tilesPerColumn = Math.ceil(this.scaledHeight / this.tileSize);
    this.totalTiles = this.tilesPerRow * this.tilesPerColumn;

    const MAX_TILES = 100;
    if (this.totalTiles > MAX_TILES) {
      const optimalTileSize = Math.ceil(Math.sqrt((this.scaledWidth * this.scaledHeight) / MAX_TILES));
      this.tileSize = Math.max(optimalTileSize, 120);
      this.tilesPerRow = Math.ceil(this.scaledWidth / this.tileSize);
      this.tilesPerColumn = Math.ceil(this.scaledHeight / this.tileSize);
      this.totalTiles = this.tilesPerRow * this.tilesPerColumn;
    }
  }

  initializeScreenDimensions(): void {
    try {
      const { width, height } = this.robot.getScreenSize();
      this.screenWidth = width;
      this.screenHeight = height;
      this.detectDpiScale();
      this._applyTileGeometry();
    } catch (error: any) {
      remoteLog.error("Screen dimensions error:", error);
      this.screenWidth = 1920;
      this.screenHeight = 1080;
      this.dpiScale = 1;
      this.captureWidth = 1920;
      this.captureHeight = 1080;
      this.scaledWidth = 1728;
      this.scaledHeight = 972;
      this.tileSize = 120;
      this.tilesPerRow = Math.ceil(this.scaledWidth / this.tileSize);
      this.tilesPerColumn = Math.ceil(this.scaledHeight / this.tileSize);
      this.totalTiles = this.tilesPerRow * this.tilesPerColumn;
    }
  }

  detectDpiScale(): void {
    if (process.platform === "darwin") {
      // Read the display's scale factor instead of probing with a capture: a
      // robotjs capture SIGSEGVs the whole host when the screen is locked or
      // asleep (screen-sleep probe), and that probe only ever wanted the scale.
      this.dpiScale = this._detectDpiScaleDarwin();
    } else if (process.platform === "win32") {
      this.dpiScale = this._detectDpiScaleWin32();
    } else {
      this.dpiScale = 1;
    }

    this.captureWidth = Math.floor(this.screenWidth * this.dpiScale);
    this.captureHeight = Math.floor(this.screenHeight * this.dpiScale);
  }

  _detectDpiScaleDarwin(): number {
    const toScale = (n: unknown): number => {
      const v = Number(n);
      return v >= 1 && v <= 4 ? v : 1;
    };
    // node-screenshots reports the backing scale per monitor without touching
    // the framebuffer (the default capture lib on darwin is nodeScreenshots).
    try {
      if (this._monitor?.scaleFactor) return toScale(this._monitor.scaleFactor());
      const mod = requireCjs("node-screenshots");
      const Monitor = mod.Monitor || mod.default?.Monitor;
      const all: Monitor[] = Monitor.all() || [];
      const main = all.find((m) => m.isPrimary?.()) || all[0];
      if (main) return toScale(main.scaleFactor());
    } catch { /* fall through */ }
    // NSScreen.backingScaleFactor via JXA: answers with the screen locked and
    // asleep, where Monitor.all() returns nothing. No pixel capture anywhere.
    try {
      const out = execSync(
        'osascript -l JavaScript -e \'ObjC.import("AppKit"); $.NSScreen.mainScreen.backingScaleFactor\'',
        { encoding: "utf8", timeout: 3000 }
      ).trim();
      return toScale(out);
    } catch { return 1; }
  }

  _detectDpiScaleWin32(): number {
    remoteLog.dpi(`🔍 [DPI Detection] screenWidth from robot: ${this.screenWidth}x${this.screenHeight}`);

    try {
      const out = execSync(
        "powershell -NonInteractive -NoProfile -WindowStyle Hidden -command \"try{Get-ItemPropertyValue 'HKCU:\\Control Panel\\Desktop\\WindowMetrics' -Name AppliedDPI}catch{0}\"",
        { encoding: "utf8", windowsHide: true }
      ).trim();
      const dpi = Number(out);
      remoteLog.dpi(`🔍 [DPI Detection] Strategy 1 (Registry AppliedDPI): ${dpi} DPI`);
      if (dpi >= 96) {
        const scale = dpi / 96;
        remoteLog.dpi(`✅ [DPI Detection] Using registry scale: ${scale}x (${dpi}/96)`);
        return scale;
      }
    } catch (err: any) {
      remoteLog.dpi(`❌ [DPI Detection] Strategy 1 failed: ${err.message}`);
    }

    try {
      const out = execSync(
        "powershell -NonInteractive -NoProfile -WindowStyle Hidden -command \"(Get-WmiObject -Class Win32_VideoController | Select-Object -First 1).CurrentHorizontalResolution\"",
        { encoding: "utf8", windowsHide: true }
      ).trim();
      const physW = Number(out);
      remoteLog.dpi(`🔍 [DPI Detection] Strategy 2 (WMI): physical width = ${physW}px`);
      if (physW > 0 && physW > this.screenWidth) {
        const scale = physW / this.screenWidth;
        remoteLog.dpi(`✅ [DPI Detection] Using WMI scale: ${scale}x (${physW}/${this.screenWidth})`);
        return scale;
      }
    } catch (err: any) {
      remoteLog.dpi(`❌ [DPI Detection] Strategy 2 failed: ${err.message}`);
    }

    try {
      const out = execSync(
        "powershell -NonInteractive -NoProfile -WindowStyle Hidden -command \"Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class Disp{[DllImport(\\\"user32\\\")]public static extern bool EnumDisplaySettings(string d,int m,ref DEVMODE dm);[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Ansi)]public struct DEVMODE{[MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)]public string dmDeviceName;public short dmSpecVersion,dmDriverVersion,dmSize,dmDriverExtra;public int dmFields;public int dmPositionX,dmPositionY,dmDisplayOrientation,dmDisplayFixedOutput;public short dmColor,dmDuplex,dmYResolution,dmTTOption,dmCollate;[MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)]public string dmFormName;public short dmLogPixels;public int dmBitsPerPel,dmPelsWidth,dmPelsHeight,dmDisplayFlags,dmDisplayFrequency;}}'; $dm=New-Object Disp+DEVMODE; $dm.dmSize=[System.Runtime.InteropServices.Marshal]::SizeOf($dm); [Disp]::EnumDisplaySettings($null,-1,[ref]$dm) | Out-Null; Write-Output $dm.dmPelsWidth\"",
        { encoding: "utf8", windowsHide: true }
      ).trim();
      const physW = Number(out);
      remoteLog.dpi(`🔍 [DPI Detection] Strategy 3 (EnumDisplaySettings): physical width = ${physW}px`);
      if (physW > 0 && physW > this.screenWidth) {
        const scale = physW / this.screenWidth;
        remoteLog.dpi(`✅ [DPI Detection] Using EnumDisplaySettings scale: ${scale}x (${physW}/${this.screenWidth})`);
        return scale;
      }
    } catch (err: any) {
      remoteLog.dpi(`❌ [DPI Detection] Strategy 3 failed: ${err.message}`);
    }

    remoteLog.dpi(`⚠️ [DPI Detection] All strategies failed, fallback to 1x`);
    return 1;
  }

  async captureFullScreen(): Promise<capture.CaptureResult> {
    const result = await capture.captureFull(this._monitor);
    return {
      buffer: result.buffer,
      width: result.width,
      height: result.height,
      channels: result.channels,
      format: result.format
    };
  }

  async getSharedScreenCapture(): Promise<capture.CaptureResult> {
    const now = Date.now();
    if (this.sharedScreenCache && (now - this.lastCaptureTime) < this.CACHE_TTL) {
      return this.sharedScreenCache;
    }
    this.sharedScreenCache = await this.captureFullScreen();
    this.lastCaptureTime = now;
    return this.sharedScreenCache;
  }

  async getCaptureForStreaming(): Promise<capture.CaptureResult> {
    if (!this._prefetchCapture) {
      const data = await this.captureFullScreen();
      this._prefetchCapture = this.captureFullScreen();
      return data;
    }
    let data: capture.CaptureResult;
    try {
      data = await this._prefetchCapture;
    } catch (err) {
      this._prefetchCapture = null;
      throw err;
    }
    this._prefetchCapture = this.captureFullScreen();
    return data;
  }

  clearScreenCache(): void {}

  async detectChangedTiles(): Promise<ProcessedTile[]> {
    const result = await this.detectChangedTilesWithHashes();
    return result.tiles;
  }

  async detectChangedTilesWithHashes(): Promise<{ tiles: ProcessedTile[]; currentHashes: number[] }> {
    if (this.isProcessing) return { tiles: [], currentHashes: Array.from(this.lastTileChecksums.values()) };
    this.isProcessing = true;

    const tStart = this.metrics.now();
    let tCaptureEnd = tStart, tChecksumEnd = tStart;

    try {
      const screenData = await this.getCaptureForStreaming();
      tCaptureEnd = this.metrics.now();

      const changedTiles: ProcessedTile[] = [];
      const changedTileIndices: number[] = [];
      const currentTileHashes = new Map<number, number>();
      this.frameCount++;

      const activeSet = this.activeTileSet;

      for (let i = 0; i < this.totalTiles; i++) {
        if (activeSet && !activeSet.has(i)) continue;
        const checksum = this.calculateTileChecksumDirect(screenData, i);
        currentTileHashes.set(i, checksum);
      }
      tChecksumEnd = this.metrics.now();

      const currentHashes = Array.from(currentTileHashes.values());

      if (this.lastTileChecksums.size === 0) {
        const indices: number[] = [];
        for (let i = 0; i < this.totalTiles; i++) {
          if (activeSet && !activeSet.has(i)) continue;
          indices.push(i);
        }
        const results = await this._runTiles(screenData, indices, currentTileHashes);
        changedTiles.push(...results);
        this._recordFrame(tStart, tCaptureEnd, tChecksumEnd, changedTiles, screenData);
        return { tiles: changedTiles, currentHashes };
      }

      for (let i = 0; i < this.totalTiles; i++) {
        if (activeSet && !activeSet.has(i)) continue;
        const checksum = currentTileHashes.get(i);
        const lastChecksum = this.lastTileChecksums.get(i);
        if (checksum !== lastChecksum) {
          changedTileIndices.push(i);
        }
      }

      const changePercentage = changedTileIndices.length / this.totalTiles;

      if (changePercentage > this.changeThreshold) {
        const indices: number[] = [];
        for (let i = 0; i < this.totalTiles; i++) {
          if (activeSet && !activeSet.has(i)) continue;
          indices.push(i);
        }
        const results = await this._runTiles(screenData, indices, currentTileHashes);
        changedTiles.push(...results.map(t => ({ ...t, fullRefresh: true })));
      } else if (changedTileIndices.length > 0) {
        const results = await this._runTiles(screenData, changedTileIndices, currentTileHashes);
        changedTiles.push(...results);
      }

      this._recordFrame(tStart, tCaptureEnd, tChecksumEnd, changedTiles, screenData);

      return { tiles: changedTiles, currentHashes };
    } finally {
      this.isProcessing = false;
    }
  }

  async processTileAsync(
    screenData: capture.CaptureResult,
    tileIndex: number,
    cachedTileData: ExtractedTile | null = null,
    hashOverride: number | null = null,
    slotId: number | null = null,
    preResized: Map<number, PreResizedTile> | null = null
  ): Promise<ProcessedTile> {
    const pre = preResized?.get(tileIndex);
    const { row, col } = this.getTilePosition(tileIndex);
    if (pre) {
      const imageBuffer = await encodeJpeg(pre.buffer, pre.width, pre.height, 4, this.compressionQuality, "rgba");
      return {
        type: "tile-update",
        tileIndex,
        x: col * this.tileSize,
        y: row * this.tileSize,
        width: pre.srcWidth,
        height: pre.srcHeight,
        imageBuffer,
        hash: hashOverride ?? this.lastTileChecksums.get(tileIndex) ?? 0,
        timestamp: Date.now(),
        frameCount: this.frameCount
      };
    }

    const tileData = cachedTileData || this.extractTile(screenData, tileIndex, slotId);
    const imageBuffer = await this.compressTileImage(tileData.buffer, tileData.width, tileData.height, slotId);

    return {
      type: "tile-update",
      tileIndex,
      x: col * this.tileSize,
      y: row * this.tileSize,
      width: tileData.width,
      height: tileData.height,
      imageBuffer,
      hash: hashOverride ?? this.lastTileChecksums.get(tileIndex) ?? 0,
      timestamp: Date.now(),
      frameCount: this.frameCount
    };
  }

  commitHashes(sentTiles: Array<{ tileIndex: number; hash: number }>): void {
    for (const t of sentTiles) this.lastTileChecksums.set(t.tileIndex, t.hash);
  }

  calculateTileChecksumDirect(screenData: capture.CaptureResult, tileIndex: number): number {
    const { row, col } = this.getTilePosition(tileIndex);
    const startX = col * this.tileSize;
    const startY = row * this.tileSize;
    const endX = Math.min(startX + this.tileSize, screenData.width);
    const endY = Math.min(startY + this.tileSize, screenData.height);
    const tileWidth = endX - startX;
    const tileHeight = endY - startY;
    const channels = screenData.channels;
    const screenRowBytes = screenData.width * channels;

    let sum = 0;
    const { rowStep, colStep } = REMOTE_CONFIG.pipeline.checksumSampling;

    for (let y = 0; y < tileHeight; y += rowStep) {
      // Sheared grid: shift sampled row by +1px (mod colStep) to catch 1px vertical carets.
      const ox = ((y / rowStep) | 0) % colStep;
      const rowOffset = (startY + y) * screenRowBytes + (startX + ox) * channels;
      for (let x = ox; x < tileWidth; x += colStep) {
        const offset = rowOffset + (x - ox) * channels;
        // Position-weighted to prevent thin-caret pixel deltas cancelling out.
        const w = x + 1;
        sum = (sum + screenData.buffer[offset] * w) >>> 0;
        sum ^= screenData.buffer[offset + 1] << 1;
        sum = (sum + screenData.buffer[offset + 2] * w) >>> 0;
        sum ^= screenData.buffer[offset + 3] << 2;
      }
    }
    return sum >>> 0;
  }

  setFocusRect(rect: FocusRect | null): void {
    if (!rect) {
      this.activeTileSet = null;
      return;
    }
    const pad = REMOTE_CONFIG.focus.paddingTiles;
    const col0 = Math.max(0, Math.floor(rect.x / this.tileSize) - pad);
    const row0 = Math.max(0, Math.floor(rect.y / this.tileSize) - pad);
    const col1 = Math.min(this.tilesPerRow - 1, Math.floor((rect.x + rect.w) / this.tileSize) + pad);
    const row1 = Math.min(this.tilesPerColumn - 1, Math.floor((rect.y + rect.h) / this.tileSize) + pad);

    const nextSet = new Set<number>();
    for (let r = row0; r <= row1; r++) {
      for (let c = col0; c <= col1; c++) {
        nextSet.add(r * this.tilesPerRow + c);
      }
    }
    const prevSet = this.activeTileSet;
    if (prevSet) {
      for (const idx of nextSet) {
        if (!prevSet.has(idx)) this.lastTileChecksums.delete(idx);
      }
    }
    this.activeTileSet = nextSet;
  }

  getTilePosition(tileIndex: number): TilePosition {
    return {
      row: Math.floor(tileIndex / this.tilesPerRow),
      col: tileIndex % this.tilesPerRow
    };
  }

  _getScratch(pool: Buffer[], slotId: number, size: number): Buffer {
    let buf = pool[slotId];
    if (!buf || buf.length < size) {
      buf = Buffer.allocUnsafe(size);
      pool[slotId] = buf;
    }
    return buf.subarray(0, size);
  }

  extractTile(screenData: capture.CaptureResult, tileIndex: number, slotId: number | null = null): ExtractedTile {
    const { row, col } = this.getTilePosition(tileIndex);
    const startX = col * this.tileSize;
    const startY = row * this.tileSize;
    const endX = Math.min(startX + this.tileSize, screenData.width);
    const endY = Math.min(startY + this.tileSize, screenData.height);
    const tileWidth = endX - startX;
    const tileHeight = endY - startY;
    const channels = screenData.channels;
    const rowBytes = tileWidth * channels;
    const size = tileWidth * tileHeight * channels;

    const tileBuffer = slotId === null
      ? Buffer.allocUnsafe(size)
      : this._getScratch(this._scratchExtract, slotId, size);

    for (let y = 0; y < tileHeight; y++) {
      const srcOffset = ((startY + y) * screenData.width + startX) * channels;
      const dstOffset = y * rowBytes;
      screenData.buffer.copy(tileBuffer, dstOffset, srcOffset, srcOffset + rowBytes);
    }

    return { buffer: tileBuffer, width: tileWidth, height: tileHeight, channels, tileIndex, x: startX, y: startY };
  }

  _stats(): ResizeStats {
    if (!this._resizeStats) {
      this._resizeStats = { frames: 0, tiles: 0, gpuBatch: 0, gpu: 0, vImage: 0, sharp: 0, fallbacks: 0, batchMs: 0, procMs: 0 };
    }
    return this._resizeStats;
  }

  _batchResize(screenData: capture.CaptureResult, indices: number[]): Map<number, PreResizedTile> | null {
    const p = REMOTE_CONFIG.pipeline;
    const scale = this.scaleFactor;
    if (!p.gpuBatchResize || !(scale > 0 && scale < 1)) return null;
    const gpu = getGpuResize();
    if (!gpu) return null;

    const ts = this.tileSize;
    if (screenData.channels !== 4 || ts * ts * 4 > gpu.maxTileBytes) return null;
    const targetW = Math.max(1, Math.floor(ts * scale));
    const targetH = targetW;
    const full = indices.filter((i) => {
      const { row, col } = this.getTilePosition(i);
      return col * ts + ts <= screenData.width && row * ts + ts <= screenData.height;
    });
    if (full.length < (p.gpuBatchMinTiles || 2)) return null;

    const channels = screenData.channels;
    const tileBytes = ts * ts * channels;
    const rowBytes = ts * channels;
    const outTileBytes = targetW * targetH * 4;
    const chunkMax = gpu.maxBatchTiles;
    const outAll = this._getScratch(this._scratchPackOut, 0, full.length * outTileBytes);
    const packed = this._getScratch(this._scratchPack, 0, Math.min(full.length, chunkMax) * tileBytes);

    const map = new Map<number, PreResizedTile>();
    for (let start = 0; start < full.length; start += chunkMax) {
      const n = Math.min(chunkMax, full.length - start);
      for (let t = 0; t < n; t++) {
        const { row, col } = this.getTilePosition(full[start + t]);
        const base = t * tileBytes;
        for (let y = 0; y < ts; y++) {
          const src = ((row * ts + y) * screenData.width + col * ts) * channels;
          screenData.buffer.copy(packed, base + y * rowBytes, src, src + rowBytes);
        }
      }
      if (p.inputFormat === "bgra") bgraToRgbaInPlace(packed.subarray(0, n * tileBytes));

      const slice = outAll.subarray(start * outTileBytes, (start + n) * outTileBytes);
      try {
        resizeTilesBatch(gpu, packed, n, ts, ts, targetW, targetH, slice);
      } catch (e: any) {
        this._stats().fallbacks++;
        remoteLog.error("gpu batch resize failed, per-tile fallback:", e.message);
        return map.size ? map : null;
      }
      for (let t = 0; t < n; t++) {
        const off = (start + t) * outTileBytes;
        map.set(full[start + t], {
          buffer: outAll.subarray(off, off + outTileBytes),
          width: targetW,
          height: targetH,
          srcWidth: ts,
          srcHeight: ts
        });
      }
      this._stats().gpuBatch += n;
    }
    return map;
  }

  async _runTiles(screenData: capture.CaptureResult, indices: number[], currentTileHashes: Map<number, number>): Promise<ProcessedTile[]> {
    const t0 = performance.now();
    const pre = this._batchResize(screenData, indices);
    const t1 = performance.now();
    const results = await mapLimit(indices, REMOTE_CONFIG.pipeline.tileConcurrency,
      (i, _idx, slot) => this.processTileAsync(screenData, i, null, currentTileHashes.get(i) ?? null, slot, pre));
    this._recordResizeStats(indices.length, t1 - t0, performance.now() - t1);
    return results;
  }

  _recordResizeStats(tiles: number, batchMs: number, procMs: number): void {
    if (!REMOTE_CONFIG.logging.resizeStats) return;
    const s = this._stats();
    s.frames++; s.tiles += tiles; s.batchMs += batchMs; s.procMs += procMs;
    const every = REMOTE_CONFIG.logging.resizeStatsEveryFrames || 60;
    if (s.frames < every) return;
    const per = (v: number) => (v / s.frames).toFixed(2);
    const resized = s.gpuBatch + s.gpu + s.vImage + s.sharp;
    remoteLog.stats(`📐 [Resize/${s.frames}f] ${per(s.tiles)} tiles/f | scale ${this.scaleFactor} | resized ${resized}/${Math.round(s.tiles)} → gpuBatch ${s.gpuBatch} gpu ${s.gpu} vImage ${s.vImage} sharp ${s.sharp} | fallback ${s.fallbacks} | batch ${per(s.batchMs)}ms encode ${per(s.procMs)}ms per frame`);
    this._resizeStats = { frames: 0, tiles: 0, gpuBatch: 0, gpu: 0, vImage: 0, sharp: 0, fallbacks: 0, batchMs: 0, procMs: 0 };
  }

  async compressTileImage(buffer: Buffer, width: number, height: number, slotId: number | null = null): Promise<Buffer> {
    const scale = this.scaleFactor;
    if (scale && scale > 0 && scale < 1) {
      const targetW = Math.max(1, Math.floor(width * scale));
      const targetH = Math.max(1, Math.floor(height * scale));
      // Sharp requires RGBA; swap BGRA->RGBA in a copy first if needed.
      const { inputFormat } = REMOTE_CONFIG.pipeline;
      let raw = buffer;
      let channels = 4;
      if (inputFormat === "bgra") {
        if (slotId === null) {
          raw = Buffer.from(buffer);
        } else {
          raw = this._getScratch(this._scratchSwap, slotId, buffer.length);
          buffer.copy(raw);
        }
        bgraToRgbaInPlace(raw);
      }
      const gpu = REMOTE_CONFIG.pipeline.gpuResize ? getGpuResize() : null;
      if (gpu) {
        try {
          const resized = resizeTile(gpu, "bilinear", raw, width, height, targetW, targetH);
          this._stats().gpu++;
          return encodeJpeg(resized, targetW, targetH, channels, this.compressionQuality);
        } catch (e: any) {
          this._stats().fallbacks++;
          remoteLog.error("gpuResize failed, sharp fallback:", e.message);
        }
      }
      // vImage matches sharp on square tiles; edge tiles use sharp.
      const vi = REMOTE_CONFIG.pipeline.vImageResize && width === height ? getVImageResize() : null;
      if (vi) {
        try {
          const resized = resizeTileVImage(vi, raw, width, height, targetW, targetH, slotId);
          this._stats().vImage++;
          return encodeJpeg(resized, targetW, targetH, channels, this.compressionQuality);
        } catch (e: any) {
          this._stats().fallbacks++;
          remoteLog.error("vImageResize failed, sharp fallback:", e.message);
        }
      }
      this._stats().sharp++;
      const { tileFormat, webpEffort } = REMOTE_CONFIG.pipeline;
      const resized = sharp(raw, { raw: { width, height, channels: channels as 1 | 2 | 3 | 4 } })
        .resize(targetW, targetH, { kernel: "lanczos3", fastShrinkOnLoad: false });
      return tileFormat === "webp"
        ? resized.webp({ quality: this.compressionQuality, effort: webpEffort }).toBuffer()
        : resized.jpeg({ quality: this.compressionQuality }).toBuffer();
    }
    return encodeJpeg(buffer, width, height, 4, this.compressionQuality);
  }

  pickProfile({ zoom = 1, viewerWidth = 0, dpr = 1 }: { zoom?: number; viewerWidth?: number; dpr?: number } = {}): Profile | AdaptiveTier | null {
    const hostW = this.captureWidth || this.screenWidth || 1;
    const vw = viewerWidth > 0 ? viewerWidth : hostW;
    const z = zoom > 0 ? zoom : 1;
    const d = dpr > 0 ? dpr : 1;
    const effective = (vw * z * d) / hostW;

    const pipeline = REMOTE_CONFIG.pipeline;
    if (pipeline.scaleMode !== "smooth") {
      const tiers = pipeline.adaptiveTiers || [];
      if (!tiers.length) return null;
      const margin = pipeline.tierHysteresis || 0;
      const prev = this._currentTier;
      for (const t of tiers) {
        const threshold = prev && t === prev ? t.minEffective - margin : t.minEffective;
        if (effective >= threshold) {
          this._currentTier = t;
          return t;
        }
      }
      const last = tiers[tiers.length - 1];
      this._currentTier = last;
      return last;
    }

    const minS = pipeline.minOutputScale ?? 0.25;
    const maxS = pipeline.maxOutputScale ?? 1;
    const outputScale = Math.max(minS, Math.min(maxS, effective));
    const profile: Profile = { outputScale, jpegQuality: pipeline.qualityFloor ?? 80 };
    this._currentTier = profile;
    return profile;
  }

  setProfile(profile: Profile | AdaptiveTier | null): void {
    if (!profile) return;
    const nextScale = profile.outputScale ?? this.scaleFactor;
    const nextQuality = profile.jpegQuality ?? this.compressionQuality;
    if (nextScale === this.scaleFactor && nextQuality === this.compressionQuality) return;

    this.scaleFactor = nextScale;
    this.compressionQuality = nextQuality;
    this.lastTileChecksums.clear();
  }

  _recordFrame(
    tStart: number,
    tCaptureEnd: number,
    tChecksumEnd: number,
    tiles: ProcessedTile[],
    screenData: capture.CaptureResult
  ): void {
    this._recordFocusFrame(tiles);
    if (!this.metrics.cfg.metrics) return;
    const tEnd = this.metrics.now();
    const tileBytes = tiles.map(t => t.imageBuffer?.length || 0);
    const rawBytes = screenData ? (screenData.width * screenData.height * screenData.channels) : 0;
    this.metrics.record({
      capture: tCaptureEnd - tStart,
      checksum: tChecksumEnd - tCaptureEnd,
      encode: tEnd - tChecksumEnd,
      total: tEnd - tStart,
      changedTiles: tiles.length,
      totalTiles: this.totalTiles,
      tileBytes,
      rawBytes
    });
  }

  _recordFocusFrame(tiles: ProcessedTile[]): void {
    const s = this.focusStats;
    s.frames++;
    s.scanned += this.activeTileSet ? this.activeTileSet.size : this.totalTiles;
    s.changed += tiles.length;
    for (const t of tiles) s.bytes += t.imageBuffer?.length || 0;

    if (s.frames < REMOTE_CONFIG.logging.focusEveryFrames) return;
    const avgScanned = (s.scanned / s.frames).toFixed(0);
    const avgChanged = (s.changed / s.frames).toFixed(1);
    const avgKB = (s.bytes / s.frames / 1024).toFixed(1);
    const savedPct = this.totalTiles ? ((1 - Number(avgScanned) / this.totalTiles) * 100).toFixed(0) : 0;
    const mode = this.activeTileSet ? "focus" : "full";
    remoteLog.focus(`🎯 [Focus/${mode}] ${s.frames}f | scan ${avgScanned}/${this.totalTiles} tiles (saved ${savedPct}%) | changed ${avgChanged}/f | data ${avgKB}KB/f`);
    this.focusStats = { frames: 0, scanned: 0, changed: 0, bytes: 0 };
  }

  async getScreenDimensions(): Promise<ScreenDimensions> {
    try {
      const screenData = await this.captureFullScreen();
      this.scaledWidth = screenData.width;
      this.scaledHeight = screenData.height;
      this.tilesPerRow = Math.ceil(screenData.width / this.tileSize);
      this.tilesPerColumn = Math.ceil(screenData.height / this.tileSize);
      this.totalTiles = this.tilesPerRow * this.tilesPerColumn;
    } catch (error: any) {
      const now = Date.now();
      if (!this.lastDimErrorAt || now - this.lastDimErrorAt > 10000) {
        remoteLog.error("Error getting dimensions:", error);
        this.lastDimErrorAt = now;
      }
    }

    return {
      width: this.scaledWidth,
      height: this.scaledHeight,
      tileWidth: this.tileSize,
      tileHeight: this.tileSize,
      tileCount: this.totalTiles,
      scaleFactor: this.scaleFactor,
      originalWidth: this.screenWidth,
      originalHeight: this.screenHeight
    };
  }

  async compareClientTileHashes(clientTileHashes?: number[]): Promise<{ tiles: ProcessedTile[]; currentHashes: number[]; changedIndices?: number[] }> {
    if (this.isProcessing) return { tiles: [], currentHashes: [], changedIndices: [] };
    this.isProcessing = true;

    try {
      const screenData = await this.getSharedScreenCapture();
      const changedTiles: ProcessedTile[] = [];
      const changedTileIndices: number[] = [];
      this.frameCount++;

      const activeSet = this.activeTileSet;

      const currentTileHashes = new Map<number, number>();
      for (let i = 0; i < this.totalTiles; i++) {
        if (activeSet && !activeSet.has(i)) continue;
        const checksum = this.calculateTileChecksumDirect(screenData, i);
        currentTileHashes.set(i, checksum);
        this.lastTileChecksums.set(i, checksum);
      }

      if (!clientTileHashes || clientTileHashes.length === 0) {
        const indices: number[] = [];
        for (let i = 0; i < this.totalTiles; i++) {
          if (activeSet && !activeSet.has(i)) continue;
          indices.push(i);
        }
        const results = await mapLimit(indices, REMOTE_CONFIG.pipeline.tileConcurrency, i => this.processTileAsync(screenData, i));
        changedTiles.push(...results);
        return { tiles: changedTiles, currentHashes: Array.from(currentTileHashes.values()) };
      }

      for (let i = 0; i < this.totalTiles; i++) {
        if (activeSet && !activeSet.has(i)) continue;
        if (clientTileHashes[i] !== currentTileHashes.get(i)) {
          changedTileIndices.push(i);
        }
      }

      const changePercentage = changedTileIndices.length / this.totalTiles;

      if (changePercentage > this.changeThreshold) {
        const indices: number[] = [];
        for (let i = 0; i < this.totalTiles; i++) {
          if (activeSet && !activeSet.has(i)) continue;
          indices.push(i);
        }
        const results = await mapLimit(indices, REMOTE_CONFIG.pipeline.tileConcurrency, i => this.processTileAsync(screenData, i));
        changedTiles.push(...results.map(t => ({ ...t, fullRefresh: true })));
      } else if (changedTileIndices.length > 0) {
        const results = await mapLimit(changedTileIndices, REMOTE_CONFIG.pipeline.tileConcurrency, i => this.processTileAsync(screenData, i));
        changedTiles.push(...results);
      }

      this._recordFocusFrame(changedTiles);
      return { tiles: changedTiles, currentHashes: Array.from(currentTileHashes.values()), changedIndices: changedTileIndices };
    } finally {
      this.isProcessing = false;
    }
  }

  clearMemory(): void {
    this.sharedScreenCache = null;
    this.lastCaptureTime = 0;
    this.lastTileChecksums.clear();
    this._scratchExtract = [];
    this._scratchSwap = [];
    this._traceFrames = 50;
    this._prefetchCapture = null;
  }

  reset(): void {
    this.lastTileChecksums.clear();
    this.frameCount = 0;
  }

  cleanup(): void {
    try {
      if (fs.existsSync(this.tempDir)) {
        const files = fs.readdirSync(this.tempDir);
        files.forEach(file => fs.unlinkSync(path.join(this.tempDir, file)));
      }
    } catch (error: any) {
      remoteLog.warn(`Cleanup error: ${error.message}`);
    }
  }
}
