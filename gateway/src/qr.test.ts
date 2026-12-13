import test from "node:test";
import assert from "node:assert/strict";
import { encodeQr, qrSvg } from "./qr.js";
import { downloadLocation, downloadQrSvg, parseDownloadPlatform, type ReleaseInfo } from "./downloads.js";

// Reference symbol from an independent encoder (python-qrcode 7.4.2, byte mode, level M, mask 3).
const reference = [
  "#######.#.#...#.#..##.#######",
  "#.....#.#..####..#..#.#.....#",
  "#.###.#.....##.....#..#.###.#",
  "#.###.#.#..#.###.##.#.#.###.#",
  "#.###.#...##.####..#..#.###.#",
  "#.....#...#...#.#####.#.....#",
  "#######.#.#.#.#.#.#.#.#######",
  "........##.##..####.#........",
  "#.##.###...##.######..#..#.##",
  "#.##.#.#.#.#.#..#.#######...#",
  "###.#.###.##..#.###.###.#.##.",
  "#.###......#.##.#...#####...#",
  "##..#####.#.####.#.#.....##..",
  "##.#.#...#....###..##.#...###",
  "..#...#...#####..###.#.##.###",
  ".###.#.###.##...#..#....#..#.",
  "...#..##.#.##.##..#..#.###.#.",
  "..###..#.###...##.#.#..#.###.",
  "#..#.##.##...###.#..##.##.#..",
  "....##.....####.###..#....#..",
  ".#..###...#####.###########..",
  "........##.#....###.#...#####",
  "#######.#.#.#.#.#.###.#.##.#.",
  "#.....#.#..####.#...#...##..#",
  "#.###.#..##.#..#.#..#####.###",
  "#.###.#.#...##.##...##.###..#",
  "#.###.#.#.##.#....#....#..#.#",
  "#.....#....#..#.#.#.#.##.#.#.",
  "#######.#..##..#..###.#..#.#.",
];
const render = (m: boolean[][]) => m.map(r => r.map(c => (c ? "#" : ".")).join(""));

test("QR encoder matches an independent encoder bit for bit", () => {
  assert.deepEqual(render(encodeQr("https://wecommander.app/download/android", 3)), reference);
});

test("QR encoder picks the smallest version and a valid mask", () => {
  assert.equal(encodeQr("A").length, 21); // version 1
  assert.equal(encodeQr("https://wecommander.app/download/android").length, 29); // version 3
  assert.equal(encodeQr("x".repeat(150)).length, 4 * 8 + 17); // version 8 (version info block)
  assert.equal(encodeQr("x".repeat(213)).length, 57); // version 10, 16-bit length
  assert.throws(() => encodeQr("x".repeat(214)), RangeError);
  // Finder patterns in three corners, timing pattern between them.
  const m = render(encodeQr("https://example.com/download/windows"));
  const n = m.length;
  const dark = (x: number, y: number) => m[y]?.[x] === "#";
  for (const [x0, y0] of [[0, 0], [n - 7, 0], [0, n - 7]] as const) {
    for (let i = 0; i < 7; i++) { assert.ok(dark(x0 + i, y0)); assert.ok(dark(x0 + i, y0 + 6)); assert.ok(dark(x0, y0 + i)); }
    assert.ok(!dark(x0 + 1, y0 + 1));
    assert.ok(dark(x0 + 3, y0 + 3));
  }
  for (let i = 8; i < n - 8; i++) assert.equal(dark(i, 6), i % 2 === 0);
});

test("QR SVG has a quiet zone and only dark-module paths", () => {
  const svg = qrSvg("A");
  assert.match(svg, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 29 29"/);
  assert.doesNotMatch(svg, /<script|on[a-z]+=/i);
  assert.match(svg, /M4,4h1v1h-1z/); // top-left finder corner after the 4-module border
});

test("short download addresses and their QR codes", () => {
  assert.equal(parseDownloadPlatform("android"), "android");
  assert.equal(parseDownloadPlatform("windows"), "windows");
  assert.equal(parseDownloadPlatform("macos"), "macos");
  assert.equal(parseDownloadPlatform("linux"), "linux");
  assert.equal(parseDownloadPlatform("ios"), null);
  assert.equal(parseDownloadPlatform("__proto__"), null);
  const info: ReleaseInfo = {
    available: true, releaseUrl: "https://github.com/o/r/releases/tag/t", tagName: "t",
    assets: [{ name: "a.apk", size: 1, url: "https://github.com/o/r/releases/download/t/a.apk", platform: "android" }],
  };
  assert.equal(downloadLocation(info, "android"), "https://github.com/o/r/releases/download/t/a.apk");
  assert.equal(downloadLocation(info, "macos"), "https://github.com/o/r/releases/tag/t");
  const qr = downloadQrSvg("https://wecommander.app/", "android");
  assert.equal(qr.url, "https://wecommander.app/download/android");
  assert.equal(qr.svg, qrSvg("https://wecommander.app/download/android"));
  assert.equal(downloadQrSvg("https://wecommander.app", "android").svg, qr.svg);
});
