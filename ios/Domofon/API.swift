import Foundation

struct APIResponse {
    var status: Int
    var json: [String: Any]
    var networkError: String?

    var ok: Bool { networkError == nil && (json["ok"] as? Bool) == true }
    var text: String {
        if let e = networkError { return e }
        if let t = json["text"] as? String { return t }
        return ok ? "Готово" : "Ошибка сервера (\(status))"
    }
    var reason: String { (json["reason"] as? String) ?? "" }
}

// Клиент сервера домофона. Самоподписанный сертификат принимается только для адреса из настроек.
final class APIClient: NSObject, URLSessionDelegate {
    private var base = ""
    private var key = ""
    private var host = ""

    private lazy var session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 8
        cfg.timeoutIntervalForResource = 15
        cfg.waitsForConnectivity = false
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    func configure(url: String, key: String) {
        var u = url.trimmingCharacters(in: .whitespacesAndNewlines)
        if !u.isEmpty && !u.lowercased().hasPrefix("http://") && !u.lowercased().hasPrefix("https://") {
            u = "http://" + u
        }
        while u.hasSuffix("/") { u.removeLast() }
        base = u
        self.key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        host = URL(string: u)?.host ?? ""
    }

    func call(_ method: String, _ path: String, body: [String: Any]? = nil) async -> APIResponse {
        guard let url = URL(string: base + path), !host.isEmpty else {
            return APIResponse(status: 0, json: [:], networkError: "Неверный адрес сервера. Проверьте настройки")
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue(key, forHTTPHeaderField: "X-App-Key")
        if let body = body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        do {
            let (data, resp) = try await session.data(for: req)
            let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
            return APIResponse(status: status, json: json, networkError: nil)
        } catch {
            return APIResponse(status: 0, json: [:], networkError: APIClient.describe(error))
        }
    }

    static func describe(_ error: Error) -> String {
        let code = (error as? URLError)?.code
        switch code {
        case .some(.timedOut): return "Сервер не отвечает. Проверьте, что телефон и компьютер в одной сети"
        case .some(.notConnectedToInternet): return "Нет подключения к сети"
        case .some(.cannotConnectToHost), .some(.cannotFindHost): return "Не удаётся подключиться к серверу. Проверьте адрес и что программа запущена"
        case .some(.secureConnectionFailed), .some(.serverCertificateUntrusted): return "Не удалось установить защищённое соединение"
        default: return "Ошибка сети: \(error.localizedDescription)"
        }
    }

    func urlSession(_ session: URLSession,
                    didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        if space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           let trust = space.serverTrust,
           !host.isEmpty, space.host == host {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }
}
