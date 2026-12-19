import Foundation
import SwiftUI
import UIKit

struct ResultInfo: Identifiable {
    let id = UUID()
    var ok: Bool
    var title: String
    var text: String
}

struct PairRequest: Identifiable {
    let id = UUID()
    var url: String
    var key: String
}

struct ServerInfo {
    var cards: Int
    var locked: Bool
    var doorOpen: Bool
    var cardEnroll: Bool
}

@MainActor
final class Model: ObservableObject {
    @Published var url: String {
        didSet { UserDefaults.standard.set(url, forKey: "server.url"); api.configure(url: url, key: key) }
    }
    @Published var key: String {
        didSet { UserDefaults.standard.set(key, forKey: "server.key"); api.configure(url: url, key: key) }
    }
    @Published var result: ResultInfo?
    @Published var server: ServerInfo?
    @Published var online = false
    @Published var busy = false
    @Published var showSettings = false
    @Published var showEnroll = false
    @Published var pairRequest: PairRequest?
    @Published var showBind = false
    @Published var bioId: String
    @Published var bioName: String

    private let api = APIClient()
    private let scanner = NFCScanner()

    init() {
        let u = UserDefaults.standard.string(forKey: "server.url") ?? ""
        let k = UserDefaults.standard.string(forKey: "server.key") ?? ""
        url = u
        key = k
        bioId = UserDefaults.standard.string(forKey: "bio.id") ?? ""
        bioName = UserDefaults.standard.string(forKey: "bio.name") ?? ""
        api.configure(url: u, key: k)
        if !bioId.isEmpty && !Biometric.hasKey { clearBio() }
    }

    var bioBound: Bool { !bioId.isEmpty }

    var isConfigured: Bool {
        !url.trimmingCharacters(in: .whitespaces).isEmpty && !key.trimmingCharacters(in: .whitespaces).isEmpty
    }

    // MARK: подключение

    // Ссылка вида domofon://pair?u=АДРЕС&k=КЛЮЧ из QR-кода в панели
    func handleLink(_ link: URL) {
        guard link.scheme == "domofon", link.host == "pair",
              let comps = URLComponents(url: link, resolvingAgainstBaseURL: false) else { return }
        let items = comps.queryItems ?? []
        let u = items.first(where: { $0.name == "u" })?.value ?? ""
        let k = items.first(where: { $0.name == "k" })?.value ?? ""
        if !u.isEmpty && !k.isEmpty {
            pairRequest = PairRequest(url: u, key: k)
        }
    }

    func applyPair(_ req: PairRequest) {
        url = req.url
        key = req.key
        pairRequest = nil
        Task { await refresh() }
    }

    func refresh() async {
        guard isConfigured else {
            server = nil
            online = false
            return
        }
        let r = await api.call("GET", "/api/app/status")
        if r.ok {
            online = true
            server = ServerInfo(
                cards: (r.json["cards"] as? Int) ?? 0,
                locked: (r.json["locked"] as? Bool) ?? false,
                doorOpen: (r.json["doorOpen"] as? Bool) ?? false,
                cardEnroll: (r.json["cardEnroll"] as? Bool) ?? false
            )
        } else {
            online = false
            server = nil
        }
    }

    // Проверка из настроек: возвращает текст для пользователя
    func check() async -> (Bool, String) {
        guard isConfigured else { return (false, "Укажите адрес и ключ") }
        let r = await api.call("GET", "/api/app/status")
        await refresh()
        if r.ok { return (true, "Подключено. Карт в системе: \((r.json["cards"] as? Int) ?? 0)") }
        return (false, r.text)
    }

    // MARK: действия

    private func scanUID(_ prompt: String) async throws -> String {
        try await withCheckedThrowingContinuation { cont in
            scanner.scan(prompt: prompt) { cont.resume(with: $0) }
        }
    }

    private func needSetup() -> Bool {
        if isConfigured { return false }
        showSettings = true
        return true
    }

    // Открыть дверь меткой
    func openDoor() async {
        if needSetup() || busy { return }
        busy = true
        defer { busy = false }
        do {
            let uid = try await scanUID("Поднесите карту к верхней части iPhone")
            let r = await api.call("POST", "/api/app/scan", body: ["uid": uid])
            if r.ok { show(true, "Дверь открыта", r.text) } else { show(false, "Отказ", r.text) }
        } catch ScanError.cancelled {
            // пользователь закрыл окно сканирования
        } catch {
            show(false, "Не получилось", error.localizedDescription)
        }
        await refresh()
    }

    // Добавить карту. true: можно закрывать окно добавления
    func enroll(name: String, maxUses: Int) async -> Bool {
        if needSetup() || busy { return false }
        busy = true
        defer { busy = false }
        var done = false
        do {
            let uid = try await scanUID("Поднесите добавляемую карту к верхней части iPhone")
            var body: [String: Any] = ["uid": uid, "maxUses": maxUses]
            let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !n.isEmpty { body["name"] = n }
            let r = await api.call("POST", "/api/app/enroll", body: body)
            if r.ok {
                let mode = (r.json["mode"] as? String) ?? ""
                show(true, mode == "admin" ? "Метка отправлена" : "Карта добавлена", r.text)
                done = true
            } else if r.reason == "exists" {
                show(false, "Уже добавлена", r.text)
            } else if r.reason == "no_name" {
                show(false, "Нужно имя", "Введите имя карты и считайте метку ещё раз")
            } else {
                show(false, "Не получилось", r.text)
            }
        } catch ScanError.cancelled {
            // закрыто пользователем
        } catch {
            show(false, "Не получилось", error.localizedDescription)
        }
        await refresh()
        return done
    }

    // MARK: отпечаток

    func forgetBinding() { clearBio() }

    private func clearBio() {
        Biometric.deleteKey()
        bioId = ""
        bioName = ""
        UserDefaults.standard.removeObject(forKey: "bio.id")
        UserDefaults.standard.removeObject(forKey: "bio.name")
    }

    func unbindFingerprint() {
        clearBio()
        show(true, "Отпечаток отвязан", "На этом телефоне привязка удалена. В панели её тоже можно убрать.")
    }

    // Привязать отпечаток к карте по коду из панели. true: можно закрывать окно
    func bindFingerprint(code: String) async -> Bool {
        if needSetup() || busy { return false }
        let c = code.trimmingCharacters(in: .whitespacesAndNewlines)
        if c.count < 4 {
            show(false, "Нужен код", "Введите код привязки из панели")
            return false
        }
        busy = true
        defer { busy = false }
        do {
            _ = try await Biometric.authenticate(reason: "Подтвердите привязку отпечатка")
            let pub = try Biometric.makeKey()
            let r = await api.call("POST", "/api/app/bio/bind",
                                   body: ["code": c, "pub": pub, "device": UIDevice.current.name])
            if r.ok, let id = r.json["id"] as? String {
                bioId = id
                bioName = (r.json["name"] as? String) ?? ""
                UserDefaults.standard.set(bioId, forKey: "bio.id")
                UserDefaults.standard.set(bioName, forKey: "bio.name")
                Biometric.commitKey()
                show(true, "Отпечаток привязан", r.text)
                return true
            }
            Biometric.discardNewKey()
            show(false, "Не получилось", r.text)
        } catch BioError.cancelled {
            // закрыто пользователем
        } catch {
            Biometric.discardNewKey()
            show(false, "Не получилось", error.localizedDescription)
        }
        return false
    }

    // Открыть дверь отпечатком
    func openWithFingerprint() async {
        if needSetup() || busy { return }
        guard bioBound else {
            showBind = true
            return
        }
        busy = true
        defer { busy = false }
        do {
            let ctx = try await Biometric.authenticate(reason: "Откройте дверь отпечатком")
            let ch = await api.call("POST", "/api/app/bio/challenge", body: ["id": bioId])
            if !ch.ok {
                if ch.reason == "not_bound" { clearBio() }
                show(false, "Отказ", ch.text)
                return
            }
            guard let challenge = ch.json["challenge"] as? String else {
                show(false, "Не получилось", "Сервер не выдал вызов")
                return
            }
            let msg = Data("domofon:open:\(bioId):\(challenge)".utf8)
            let sig = try Biometric.sign(msg, ctx: ctx)
            let r = await api.call("POST", "/api/app/bio/open",
                                   body: ["id": bioId, "challenge": challenge, "sig": sig.base64EncodedString()])
            if r.ok { show(true, "Дверь открыта", r.text) } else { show(false, "Отказ", r.text) }
        } catch BioError.cancelled {
            // закрыто пользователем
        } catch BioError.keyLost {
            clearBio()
            show(false, "Привяжите заново", BioError.keyLost.localizedDescription)
        } catch {
            show(false, "Не получилось", error.localizedDescription)
        }
        await refresh()
    }

    func show(_ ok: Bool, _ title: String, _ text: String) {
        let g = UINotificationFeedbackGenerator()
        g.notificationOccurred(ok ? .success : .error)
        result = ResultInfo(ok: ok, title: title, text: text)
    }
}
