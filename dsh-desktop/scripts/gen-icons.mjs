#!/usr/bin/env node
/**
 * gen-icons.mjs — 生成 dsh-desktop 三平台应用图标资产（可重复执行）。
 *
 * 流程：圆角遮罩（Swift/CoreGraphics）→ iconset → icns（iconutil）
 *       → ico（Node 手写 ICONDIR 容器）→ Linux png 集合（sips 缩放）。
 *
 * 用法：node scripts/gen-icons.mjs [源图路径]
 *   源图默认 build/icon-source.png（1024x1024 全幅方形、直角、无透明边）。
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD_DIR = path.join(ROOT, 'build');
const ICONS_DIR = path.join(BUILD_DIR, 'icons');
const SOURCE_DEFAULT = path.join(BUILD_DIR, 'icon-source.png');

const MASK_RADIUS_RATIO = 0.2237; // 近似 Apple 连续圆角观感

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...opts });
}

function ensureDirs() {
  mkdirSync(BUILD_DIR, { recursive: true });
  mkdirSync(ICONS_DIR, { recursive: true });
}

/** 1. 圆角遮罩：Swift + CoreGraphics/AppKit，并断言角落/中心 alpha。 */
function applyRoundedMask(source, dest) {
  const swiftSource = `
import AppKit
import Foundation

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write("usage: mask <src.png> <dst.png>\\n".data(using: .utf8)!)
    exit(1)
}
let srcPath = args[1]
let dstPath = args[2]

guard let srcImage = NSImage(contentsOfFile: srcPath),
      let srcRep = srcImage.representations.compactMap({ $0 as? NSBitmapImageRep }).first
else {
    FileHandle.standardError.write("failed to load source image\\n".data(using: .utf8)!)
    exit(1)
}

let width = srcRep.pixelsWide
let height = srcRep.pixelsHigh
let size = NSSize(width: width, height: height)
let radius = CGFloat(${MASK_RADIUS_RATIO}) * CGFloat(min(width, height))

guard let outRep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: width,
    pixelsHigh: height,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    FileHandle.standardError.write("failed to create bitmap rep\\n".data(using: .utf8)!)
    exit(1)
}
outRep.size = size
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: outRep)
let clip = NSBezierPath(roundedRect: NSRect(origin: .zero, size: size), xRadius: radius, yRadius: radius)
clip.addClip()
NSGraphicsContext.current?.cgContext.draw(
    srcRep.cgImage!,
    in: CGRect(origin: .zero, size: size)
)
NSGraphicsContext.restoreGraphicsState()
guard let pngData = outRep.representation(using: .png, properties: [:]) else {
    FileHandle.standardError.write("failed to encode masked image\\n".data(using: .utf8)!)
    exit(1)
}
try! pngData.write(to: URL(fileURLWithPath: dstPath))

// 验证：四角 alpha 必须为 0，中心 alpha 必须为 255。
guard let checkImage = NSImage(contentsOfFile: dstPath),
      let checkRep = checkImage.representations.compactMap({ $0 as? NSBitmapImageRep }).first
else {
    FileHandle.standardError.write("failed to reload masked image\\n".data(using: .utf8)!)
    exit(1)
}
let w = checkRep.pixelsWide
let h = checkRep.pixelsHigh
func alphaAt(_ x: Int, _ y: Int) -> Int {
    guard let c = checkRep.colorAt(x: x, y: y)?.usingColorSpace(NSColorSpace.deviceRGB) else { return -1 }
    return Int((c.alphaComponent * 255).rounded())
}
let corners = [alphaAt(0, 0), alphaAt(w - 1, 0), alphaAt(0, h - 1), alphaAt(w - 1, h - 1)]
let center = alphaAt(w / 2, h / 2)
print("masked \\(w)x\\(h) radius=\\(Int(radius.rounded())) corners_alpha=\\(corners) center_alpha=\\(center)")
if corners.contains(where: { $0 != 0 }) {
    FileHandle.standardError.write("ASSERT FAILED: corner alpha != 0\\n".data(using: .utf8)!)
    exit(2)
}
if center != 255 {
    FileHandle.standardError.write("ASSERT FAILED: center alpha != 255\\n".data(using: .utf8)!)
    exit(2)
}
print("alpha assertions passed: corners=0, center=255")
`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-icon-mask-'));
  try {
    const swiftFile = path.join(tmpDir, 'mask.swift');
    const binary = path.join(tmpDir, 'mask');
    writeFileSync(swiftFile, swiftSource);
    run('swiftc', ['-O', swiftFile, '-o', binary]);
    run(binary, [source, dest]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** 2. iconset（Apple 标准 10 件）→ icns，iconset 目录随后删除。 */
function buildIcns(masked) {
  const iconset = path.join(BUILD_DIR, 'icon.iconset');
  rmSync(iconset, { recursive: true, force: true });
  mkdirSync(iconset, { recursive: true });
  const entries = [
    ['icon_16x16.png', 16],
    ['icon_16x16@2x.png', 32],
    ['icon_32x32.png', 32],
    ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128],
    ['icon_128x128@2x.png', 256],
    ['icon_256x256.png', 256],
    ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512],
    ['icon_512x512@2x.png', 1024],
  ];
  for (const [name, px] of entries) {
    resizeTo(masked, path.join(iconset, name), px);
  }
  run('iconutil', ['-c', 'icns', iconset, '-o', path.join(BUILD_DIR, 'icon.icns')]);
  rmSync(iconset, { recursive: true, force: true });
}

function resizeTo(source, dest, px) {
  copyFileSync(source, dest);
  run('sips', ['-z', String(px), String(px), dest], { stdio: 'ignore' });
}

/** 3. ICO：手写 ICONDIR/ICONDIRENTRY 头 + 内嵌 256x256 PNG（Vista 风格）。 */
function buildIco(png256, dest) {
  const png = readFileSync(png256);
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // image count
  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // width 0 => 256
  entry.writeUInt8(0, 1); // height 0 => 256
  entry.writeUInt8(0, 2); // color palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(png.length, 8); // bytes in resource
  entry.writeUInt32LE(6 + 16, 12); // data offset
  writeFileSync(dest, Buffer.concat([header, entry, png]));
}

/** 4. Linux png 集合。 */
function buildLinuxIcons(masked) {
  for (const px of [512, 256, 128, 64, 48, 32, 24, 16]) {
    resizeTo(masked, path.join(ICONS_DIR, `${px}.png`), px);
  }
}

function main() {
  const sourceArg = process.argv[2] ? path.resolve(process.argv[2]) : null;
  ensureDirs();

  const source = sourceArg ?? SOURCE_DEFAULT;
  if (!existsSync(source)) {
    console.error(`source image not found: ${source}`);
    process.exit(1);
  }
  if (path.resolve(source) !== SOURCE_DEFAULT) {
    copyFileSync(source, SOURCE_DEFAULT);
    console.log(`copied source -> ${path.relative(ROOT, SOURCE_DEFAULT)}`);
  }

  const masked = path.join(BUILD_DIR, 'icon.png');
  console.log('== rounded mask (Swift/CoreGraphics) ==');
  applyRoundedMask(SOURCE_DEFAULT, masked);

  console.log('== icon.icns (iconutil) ==');
  buildIcns(masked);

  console.log('== Linux png set ==');
  buildLinuxIcons(masked);

  console.log('== icon.ico (Node ICO container) ==');
  buildIco(path.join(ICONS_DIR, '256.png'), path.join(BUILD_DIR, 'icon.ico'));

  console.log('done: build/icon-source.png, build/icon.png, build/icon.icns, build/icon.ico, build/icons/*.png');
}

main();
