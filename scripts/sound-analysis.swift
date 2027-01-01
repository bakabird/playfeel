import CoreMedia
import Foundation
import SoundAnalysis

struct Score: Encodable {
    let label: String
    let confidence: Double
}

struct Window: Encodable {
    let start: Double
    let end: Double
    let scores: [Score]
}

final class Observer: NSObject, SNResultsObserving {
    var windows: [Window] = []
    var failure: Error?

    func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let result = result as? SNClassificationResult else { return }
        let start = result.timeRange.start.seconds
        let end = CMTimeRangeGetEnd(result.timeRange).seconds
        guard start.isFinite, end.isFinite else { return }

        let scores = result.classifications.compactMap { item -> Score? in
            guard item.confidence >= 0.15 else { return nil }
            return Score(label: item.identifier, confidence: item.confidence)
        }
        windows.append(Window(start: start, end: end, scores: scores))
    }

    func request(_ request: SNRequest, didFailWithError error: Error) {
        failure = error
    }
}

do {
    guard CommandLine.arguments.count == 2 else {
        throw CocoaError(.fileReadInvalidFileName)
    }
    let input = URL(fileURLWithPath: CommandLine.arguments[1])
    let analyzer = try SNAudioFileAnalyzer(url: input)
    let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
    request.overlapFactor = 0.5
    let observer = Observer()
    try analyzer.add(request, withObserver: observer)
    analyzer.analyze()
    if let failure = observer.failure { throw failure }
    let data = try JSONEncoder().encode(observer.windows)
    FileHandle.standardOutput.write(data)
} catch {
    FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
    exit(1)
}
