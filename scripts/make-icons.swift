import AppKit
import Foundation

// Usage: swift make-icons.swift <source-image> <public-dir> <macos-dir>
guard CommandLine.arguments.count >= 4 else {
    fputs("Usage: make-icons.swift <source-image> <public-dir> <macos-dir>\n", stderr)
    exit(1)
}

let srcPath = CommandLine.arguments[1]
let publicDir = CommandLine.arguments[2]
let macosDir = CommandLine.arguments[3]

guard let srcImage = NSImage(contentsOfFile: srcPath),
      let cgSrc = srcImage.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("Failed to load source image: \(srcPath)\n", stderr)
    exit(1)
}

// Slight centered zoom (1.18x) so the emblem has crisp Apple icon optical weight
let srcW = CGFloat(cgSrc.width)
let srcH = CGFloat(cgSrc.height)
let cropSide = min(srcW, srcH) / 1.18
let cropRect = CGRect(
    x: (srcW - cropSide) / 2.0,
    y: (srcH - cropSide) / 2.0,
    width: cropSide,
    height: cropSide
)
guard let cropped = cgSrc.cropping(to: cropRect) else {
    fputs("Failed to crop source image\n", stderr)
    exit(1)
}

func savePNG(_ cgImage: CGImage, to path: String) throws {
    let rep = NSBitmapImageRep(cgImage: cgImage)
    rep.size = NSSize(width: cgImage.width, height: cgImage.height)
    guard let data = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "make-icons", code: 1)
    }
    try data.write(to: URL(fileURLWithPath: path))
}

func renderFullBleed(size: Int) -> CGImage {
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: size, height: size))
    return ctx.makeImage()!
}

// Authentic macOS Big Sur / Sequoia icon: 824/1024 centered rounded squircle + soft shadow + glass rim
func renderMacOSSquircle(size: Int) -> CGImage {
    let s = CGFloat(size)
    let cs = CGColorSpaceCreateDeviceRGB()
    let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    ctx.interpolationQuality = .high
    ctx.clear(CGRect(x: 0, y: 0, width: s, height: s))

    let inset = s * (100.0 / 1024.0)
    let boxSide = s - inset * 2.0
    let box = CGRect(x: inset, y: inset, width: boxSide, height: boxSide)
    let radius = boxSide * 0.225
    let path = CGPath(roundedRect: box, cornerWidth: radius, cornerHeight: radius, transform: nil)

    // Soft macOS elevation shadow
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -s * 0.012),
        blur: s * 0.028,
        color: CGColor(red: 0.06, green: 0.09, blue: 0.16, alpha: 0.22)
    )
    ctx.addPath(path)
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fillPath()
    ctx.restoreGState()

    // Draw icon artwork clipped to squircle
    ctx.saveGState()
    ctx.addPath(path)
    ctx.clip()
    ctx.draw(cropped, in: box)
    ctx.restoreGState()

    // Whisper-thin subtle border so bright white icon stands out on light Finder windows
    ctx.saveGState()
    ctx.addPath(path)
    ctx.setStrokeColor(CGColor(red: 0.06, green: 0.09, blue: 0.16, alpha: 0.10))
    ctx.setLineWidth(max(1.0, s * (1.5 / 1024.0)))
    ctx.strokePath()
    ctx.restoreGState()

    return ctx.makeImage()!
}

// 1. iOS & PWA full-bleed PNG icons
try savePNG(renderFullBleed(size: 180), to: "\(publicDir)/apple-touch-icon.png")
try savePNG(renderFullBleed(size: 512), to: "\(publicDir)/icon-512.png")

// 2. macOS .iconset (all 10 standard sizes)
let iconsetDir = "\(macosDir)/AppIcon.iconset"
let fm = FileManager.default
try? fm.removeItem(atPath: iconsetDir)
try fm.createDirectory(atPath: iconsetDir, withIntermediateDirectories: true)

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in specs {
    try savePNG(renderMacOSSquircle(size: px), to: "\(iconsetDir)/\(name)")
}

// Save preview of 512px macOS icon for inspection
try savePNG(renderMacOSSquircle(size: 512), to: "\(macosDir)/AppIcon-preview.png")
print("Generated iOS icons and macOS iconset successfully.")
