// Decoders run in a short-lived helper. The parent sends length-prefixed
// bytes of previously opened files. Only the private work directory is writable by convention.
import AppKit
import PDFKit
import Vision

@main
enum FileMedia {
    static let input = FileHandle.standardInput
    static func readFile() -> Data {
        let header = input.readData(ofLength: 8)
        guard header.count == 8 else { exit(2) }
        let count = header.reduce(0) { $0 << 8 | Int($1) }
        guard count > 0, count <= 128 * 1024 * 1024 else { exit(3) }
        let data = input.readData(ofLength: count)
        guard data.count == count else { exit(2) }
        return data
    }

    static func saveText(_ text: String) throws {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { exit(4) }
        guard text.utf8.count <= 2 * 1024 * 1024 else { exit(3) }
        try Data(text.utf8).write(to: URL(fileURLWithPath: "result"), options: .withoutOverwriting)
    }

    static func image(_ action: String) throws {
        let data = readFile()
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let kind = CGImageSourceGetType(source) as String?, ["public.png","public.jpeg"].contains(kind),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int else { exit(2) }
        guard width > 0, height > 0, width <= 32_000_000 / height else { exit(3) }
        let maxSide = action == "image-compress" ? 2560 : action == "image-qr" ? 3200 : max(width,height)
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                       kCGImageSourceCreateThumbnailWithTransform: true,
                       kCGImageSourceThumbnailMaxPixelSize: maxSide] as CFDictionary
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { exit(2) }
        if action == "image-qr" {
            let request = VNDetectBarcodesRequest()
            request.symbologies = [.qr]
            try VNImageRequestHandler(cgImage: image).perform([request])
            try saveText((request.results ?? []).compactMap { $0.payloadStringValue }.joined(separator: "\n"))
            return
        }
        let png = action == "image-png"
        let url = URL(fileURLWithPath: "result")
        guard let dest = CGImageDestinationCreateWithURL(url as CFURL, (png ? "public.png" : "public.jpeg") as CFString, 1, nil) else { exit(2) }
        let output = [kCGImageDestinationLossyCompressionQuality: action == "image-compress" ? 0.72 : 0.92,
                      kCGImageDestinationBackgroundColor: CGColor(gray: 1, alpha: 1)] as CFDictionary
        CGImageDestinationAddImage(dest, image, output)
        guard CGImageDestinationFinalize(dest) else { exit(2) }
    }

    static func pdf(_ action: String, count: Int) throws {
        let output = PDFDocument()
        var text = ""
        var total = 0
        for _ in 0..<count {
            guard let doc = PDFDocument(data: readFile()), !doc.isEncrypted, doc.pageCount > 0 else { exit(2) }
            total += doc.pageCount
            guard total <= 200 else { exit(3) }
            if action == "pdf-compress" {
                var options: [PDFDocumentWriteOption: Any] = [:]
                if #available(macOS 13.4, *) {
                    options[.saveImagesAsJPEGOption] = true
                    options[.optimizeImagesForScreenOption] = true
                } else { exit(5) }
                guard doc.write(toFile: "result", withOptions: options) else { exit(2) }
                return
            }
            if action == "pdf-split" {
                try FileManager.default.createDirectory(atPath: "result", withIntermediateDirectories: false)
            }
            for n in 0..<doc.pageCount {
                try autoreleasepool {
                    guard let page = doc.page(at: n) else { exit(2) }
                    switch action {
                    case "pdf-merge": output.insert(page, at: output.pageCount)
                    case "pdf-split":
                        guard let data = page.dataRepresentation else { exit(2) }
                        try data.write(to: URL(fileURLWithPath: String(format: "result/%03d.pdf", n + 1)), options: .withoutOverwriting)
                    case "pdf-text":
                        text += (page.string ?? "") + "\n"
                        guard text.utf8.count <= 2 * 1024 * 1024 else { exit(3) }
                    default: exit(2)
                    }
                }
            }
        }
        if action == "pdf-text" { try saveText(text) }
        if action == "pdf-merge", !output.write(toFile: "result") { exit(2) }
    }

    static func main() {
        let args = CommandLine.arguments
        guard args.count == 3, let count = Int(args[2]), (1...32).contains(count) else { exit(2) }
        do {
            if args[1].hasPrefix("pdf-") { try pdf(args[1], count: count) }
            else { try image(args[1]) }
        } catch { exit(2) }
    }
}
