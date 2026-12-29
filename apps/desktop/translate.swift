import NaturalLanguage
import SwiftUI
import Translation

private struct Page: Decodable {
    let target: String
    let paragraphs: [String]
}

private func finish<T: Encodable>(_ result: T) -> Never {
    guard let data = try? JSONEncoder().encode(result) else { exit(1) }
    FileHandle.standardOutput.write(data)
    exit(0)
}

// A SwiftUI session lets macOS ask before downloading a missing language.
@main
struct TranslatePage: App {
    private let page: Page
    private let source: Locale.Language
    private let target: Locale.Language

    init() {
        guard let input = try? JSONDecoder().decode(
            Page.self, from: FileHandle.standardInput.readDataToEndOfFile()
        ) else { exit(1) }
        guard let language = NLLanguageRecognizer.dominantLanguage(
            for: input.paragraphs.joined(separator: "\n")
        ) else { finish("language") }
        page = input
        source = Locale.Language(identifier: language.rawValue)
        target = Locale.Language(identifier: input.target)
    }

    var body: some Scene {
        Window("Translate Page", id: "translation") {
            VStack(spacing: 16) {
                ProgressView("Translating on this Mac…")
                Button("Cancel") { finish("cancelled") }.keyboardShortcut(.cancelAction)
            }
            .padding(32)
            .onAppear { NSApp.activate() }
            .onDisappear { finish("cancelled") }
            .translationTask(source: source, target: target) { session in
                do {
                    let status = await LanguageAvailability().status(from: source, to: target)
                    if status == .unsupported { finish("language") }
                    if status == .supported { try await session.prepareTranslation() }

                    var requests: [TranslationSession.Request] = []
                    var paragraphForRequest: [Int] = []
                    for (index, paragraph) in page.paragraphs.enumerated() {
                        var rest = paragraph[...]
                        while !rest.isEmpty {
                            var part = rest.prefix(1500)
                            if part.endIndex != rest.endIndex,
                               let space = part.lastIndex(where: { $0.isWhitespace }) {
                                part = part[...space]
                            }
                            requests.append(.init(sourceText: String(part)))
                            paragraphForRequest.append(index)
                            rest = rest[part.endIndex...]
                        }
                    }
                    var output = Array(repeating: "", count: page.paragraphs.count)
                    for start in stride(from: 0, to: requests.count, by: 32) {
                        let batch = Array(requests[start...].prefix(32))
                        let responses = try await session.translations(from: batch)
                        guard responses.count == batch.count else { exit(1) }
                        // The non-streaming API returns responses in request order.
                        for (offset, response) in responses.enumerated() {
                            let index = paragraphForRequest[start + offset]
                            if !output[index].isEmpty { output[index] += " " }
                            output[index] += response.targetText
                        }
                    }
                    finish(output)
                } catch is CancellationError {
                    finish("cancelled")
                } catch {
                    finish("failed")
                }
            }
        }
        .windowResizability(.contentSize)
    }
}
