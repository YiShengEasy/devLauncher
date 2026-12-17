// Read an already opened descriptor. No file paths, document contents or OCR
// text are passed via command-line arguments. The parent caps runtime and bytes.
import AppKit
import PDFKit
import Vision

@main
enum Extract {
    static func recognize(_ image: CGImage) throws -> String {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        if #available(macOS 11, *) {
            request.recognitionLanguages = ["zh-Hans", "en-US"]
        }
        try VNImageRequestHandler(cgImage: image).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            .joined(separator: "\n")
    }

    static func image(_ data: Data) throws -> String {
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 3200
        ] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options)
        else { exit(2) }
        return try recognize(image)
    }

    static func pdf(_ data: Data, ocr: Bool) -> String {
        guard let pdf = PDFDocument(data: data), !pdf.isLocked else { exit(2) }
        var result = ""
        var scans = 0
        for n in 0..<min(96, pdf.pageCount) {
            autoreleasepool {
                guard let page = pdf.page(at: n) else { return }
                var line = page.string ?? ""
                if ocr && scans < 4 && line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    scans += 1
                    let image = page.thumbnail(of: NSSize(width: 1600, height: 1600), for: .mediaBox)
                    if let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                        line = (try? recognize(cg)) ?? ""
                    }
                }
                result += String(line.prefix(131072)) + "\n"
            }
            if result.utf8.count >= 131072 { break }
        }
        return result
    }

    static func main() {
        do {
            let data = FileHandle.standardInput.readData(ofLength: 32 * 1024 * 1024 + 1)
            guard data.count <= 32 * 1024 * 1024 else { exit(2) }
            let text: String
            switch CommandLine.arguments.last {
            case "pdf": text = pdf(data, ocr: false)
            case "pdf-ocr": text = pdf(data, ocr: true)
            case "image": text = try image(data)
            case "doc":
                text = try NSAttributedString(data: data, options: [.documentType: NSAttributedString.DocumentType.docFormat], documentAttributes: nil).string
            case "rtf":
                text = try NSAttributedString(data: data, options: [.documentType: NSAttributedString.DocumentType.rtf], documentAttributes: nil).string
            default: exit(2)
            }
            FileHandle.standardOutput.write(Data(text.utf8.prefix(131072)))
        } catch {
            exit(2)
        }
    }
}
