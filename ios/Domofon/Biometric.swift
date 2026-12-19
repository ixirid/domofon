import Foundation
import LocalAuthentication
import Security

enum BioError: LocalizedError {
    case unavailable(String)
    case cancelled
    case failed(String)
    case keyLost

    var errorDescription: String? {
        switch self {
        case .unavailable(let m): return m.isEmpty ? "Touch ID недоступен: добавьте отпечаток в настройках телефона" : m
        case .cancelled: return nil
        case .failed(let m): return m
        case .keyLost: return "Отпечатки на телефоне менялись, ключ сброшен. Привяжите отпечаток заново"
        }
    }
}

// Touch ID. Закрытый ключ живёт в защищённом хранилище iPhone и работает только после подтверждения отпечатком.
// Сервер получает лишь публичный ключ и проверяет подпись одноразового вызова.
enum Biometric {
    private static let tag = Data("local.domofon.bio.key".utf8)
    private static let newTag = Data("local.domofon.bio.key.new".utf8)

    static var available: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    }

    static var title: String {
        let ctx = LAContext()
        _ = ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        switch ctx.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        default: return "отпечаток"
        }
    }

    // Показывает системное окно Touch ID. Пароль телефона как запасной вариант не предлагается.
    static func authenticate(reason: String) async throws -> LAContext {
        let ctx = LAContext()
        ctx.localizedCancelTitle = "Отмена"
        ctx.localizedFallbackTitle = ""
        var err: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
            throw BioError.unavailable(err?.localizedDescription ?? "")
        }
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<LAContext, Error>) in
            ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { ok, error in
                if ok {
                    cont.resume(returning: ctx)
                    return
                }
                if let e = error as? LAError, e.code == .userCancel || e.code == .systemCancel || e.code == .appCancel {
                    cont.resume(throwing: BioError.cancelled)
                } else {
                    cont.resume(throwing: BioError.failed(error?.localizedDescription ?? "Отпечаток не подтверждён"))
                }
            }
        }
    }

    static var hasKey: Bool {
        let noUI = LAContext()
        noUI.interactionNotAllowed = true
        let q: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: false,
            kSecUseAuthenticationContext as String: noUI
        ]
        let st = SecItemCopyMatching(q as CFDictionary, nil)
        // errSecInteractionNotAllowed: ключ есть, но нужен отпечаток
        return st == errSecSuccess || st == errSecInteractionNotAllowed
    }

    static func deleteKey() {
        remove(tag)
        remove(newTag)
    }

    private static func remove(_ t: Data) {
        let q: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: t
        ]
        SecItemDelete(q as CFDictionary)
    }

    // Новый ключ становится рабочим только после успешной привязки на сервере
    static func commitKey() {
        remove(tag)
        let q: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: newTag
        ]
        let upd: [String: Any] = [kSecAttrApplicationTag as String: tag]
        SecItemUpdate(q as CFDictionary, upd as CFDictionary)
    }

    // Отбросить недействительный новый ключ, старый остаётся
    static func discardNewKey() { remove(newTag) }

    // Создаёт новый ключ. Возвращает публичный ключ (65 байт, base64).
    static func makeKey() throws -> String {
        remove(newTag)
        var priv: SecKey?
        var cfErr: Unmanaged<CFError>?

        // 1. Ключ в Secure Enclave, открывается только текущим набором отпечатков
        if let access = SecAccessControlCreateWithFlags(
            nil,
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
            [.privateKeyUsage, .biometryCurrentSet],
            &cfErr
        ) {
            let attrs: [String: Any] = [
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeySizeInBits as String: 256,
                kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
                kSecPrivateKeyAttrs as String: [
                    kSecAttrIsPermanent as String: true,
                    kSecAttrApplicationTag as String: newTag,
                    kSecAttrAccessControl as String: access
                ] as [String: Any]
            ]
            priv = SecKeyCreateRandomKey(attrs as CFDictionary, &cfErr)
        }

        // 2. Запасной вариант только для симулятора: на телефоне ключ без защиты отпечатком не создаём
        #if targetEnvironment(simulator)
        if priv == nil {
            let attrs: [String: Any] = [
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeySizeInBits as String: 256,
                kSecPrivateKeyAttrs as String: [
                    kSecAttrIsPermanent as String: true,
                    kSecAttrApplicationTag as String: newTag,
                    kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
                ] as [String: Any]
            ]
            priv = SecKeyCreateRandomKey(attrs as CFDictionary, &cfErr)
        }
        #endif

        guard let key = priv, let pub = SecKeyCopyPublicKey(key),
              let data = SecKeyCopyExternalRepresentation(pub, &cfErr) as Data? else {
            throw BioError.failed("Не удалось создать ключ в защищённом хранилище телефона")
        }
        return data.base64EncodedString()
    }

    // Подпись сообщения ключом отпечатка. ctx получен после успешного Touch ID.
    static func sign(_ message: Data, ctx: LAContext) throws -> Data {
        let q: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecReturnRef as String: true,
            kSecUseAuthenticationContext as String: ctx
        ]
        var item: CFTypeRef?
        let st = SecItemCopyMatching(q as CFDictionary, &item)
        if st == errSecItemNotFound || st == errSecAuthFailed { throw BioError.keyLost }
        guard st == errSecSuccess, let ref = item else {
            throw BioError.failed("Ключ отпечатка недоступен (код \(st))")
        }
        let key = ref as! SecKey
        var cfErr: Unmanaged<CFError>?
        guard let sig = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, message as CFData, &cfErr) as Data? else {
            let e = cfErr?.takeRetainedValue()
            let code = e.map { CFErrorGetCode($0) } ?? 0
            if code == Int(errSecAuthFailed) || code == Int(errSecItemNotFound) || code == -67675 { throw BioError.keyLost }
            throw BioError.failed("Не удалось подписать: \(e.map { ($0 as Error).localizedDescription } ?? "ошибка")")
        }
        return sig
    }
}
