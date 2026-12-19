import Foundation
import CoreNFC

enum ScanError: LocalizedError {
    case unavailable
    case cancelled
    case unreadable

    var errorDescription: String? {
        switch self {
        case .unavailable: return "На этом телефоне нет чтения NFC или оно недоступно в этой сборке приложения"
        case .cancelled: return nil
        case .unreadable: return "Не удалось прочитать метку. Эта карта не поддерживается iPhone"
        }
    }
}

// Чтение UID метки. Работает только пока открыто системное окно сканирования (по нажатию).
final class NFCScanner: NSObject, NFCTagReaderSessionDelegate {
    private var session: NFCTagReaderSession?
    private var completion: ((Result<String, Error>) -> Void)?
    private var finished = false

    static var isAvailable: Bool { NFCTagReaderSession.readingAvailable }

    func scan(prompt: String, completion: @escaping (Result<String, Error>) -> Void) {
        guard NFCTagReaderSession.readingAvailable else {
            completion(.failure(ScanError.unavailable))
            return
        }
        self.completion = completion
        self.finished = false
        guard let s = NFCTagReaderSession(pollingOption: [.iso14443], delegate: self, queue: nil) else {
            completion(.failure(ScanError.unavailable))
            return
        }
        s.alertMessage = prompt
        session = s
        s.begin()
    }

    private func finish(_ result: Result<String, Error>) {
        if finished { return }
        finished = true
        let cb = completion
        completion = nil
        session = nil
        DispatchQueue.main.async { cb?(result) }
    }

    func tagReaderSessionDidBecomeActive(_ session: NFCTagReaderSession) {}

    func tagReaderSession(_ session: NFCTagReaderSession, didInvalidateWithError error: Error) {
        let code = (error as? NFCReaderError)?.code
        if code == .readerSessionInvalidationErrorUserCanceled {
            finish(.failure(ScanError.cancelled))
        } else {
            finish(.failure(error))
        }
    }

    func tagReaderSession(_ session: NFCTagReaderSession, didDetect tags: [NFCTag]) {
        if tags.count > 1 {
            session.alertMessage = "Найдено несколько меток. Приложите одну."
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.6) { session.restartPolling() }
            return
        }
        guard let tag = tags.first else { return }
        session.connect(to: tag) { [weak self] error in
            guard let self = self else { return }
            if error != nil {
                session.invalidate(errorMessage: "Не удалось подключиться к метке. Попробуйте ещё раз")
                self.finish(.failure(ScanError.unreadable))
                return
            }
            var uid: Data?
            switch tag {
            case .miFare(let t): uid = t.identifier
            case .iso7816(let t): uid = t.identifier
            default: uid = nil
            }
            guard let data = uid, !data.isEmpty else {
                session.invalidate(errorMessage: "Эта метка не поддерживается")
                self.finish(.failure(ScanError.unreadable))
                return
            }
            let hex = data.map { String(format: "%02X", $0) }.joined()
            session.alertMessage = "Метка считана"
            session.invalidate()
            self.finish(.success(hex))
        }
    }
}
