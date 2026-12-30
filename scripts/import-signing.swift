import Foundation
import Security

func restore() throws {
    let archive = URL(fileURLWithPath: CommandLine.arguments[1])
    let keychainPath = CommandLine.arguments[2]
    let bytes = try Data(contentsOf: archive)
    var keychain: SecKeychain?
    let opened = SecKeychainOpen(keychainPath, &keychain)
    guard opened == errSecSuccess else {
        throw NSError(domain: "Keychain", code: Int(opened))
    }
    var format = SecExternalFormat.formatPKCS12
    var type = SecExternalItemType.itemTypeAggregate
    var parameters = SecItemImportExportKeyParameters()
    parameters.version = UInt32(SEC_KEY_IMPORT_EXPORT_PARAMS_VERSION)
    let title = "恢复 Rainbow Mates 固定签名" as CFString
    let prompt = "请输入签名备份的加密密码。" as CFString
    var access: SecAccess?
    let password: CFString?
    if CommandLine.arguments.last == "--stdin" {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard let value = String(data: data, encoding: .utf8), !value.isEmpty else {
            throw NSError(domain: "Missing signing password", code: 1)
        }
        password = value as CFString
        var signer: SecTrustedApplication?
        guard SecTrustedApplicationCreateFromPath("/usr/bin/codesign", &signer) == errSecSuccess,
              let signer,
              SecAccessCreate("Rainbow Mates CI" as CFString, [signer] as CFArray, &access) == errSecSuccess,
              let access else { throw NSError(domain: "Signing access", code: 1) }
        parameters.accessRef = Unmanaged.passUnretained(access)
    } else {
        password = nil
    }
    let status = withExtendedLifetime((password, title, prompt, access)) {
        if let password {
            parameters.passphrase = Unmanaged.passUnretained(password)
        } else {
            parameters.flags = .securePassphrase
            parameters.alertTitle = Unmanaged.passUnretained(title)
            parameters.alertPrompt = Unmanaged.passUnretained(prompt)
        }
        return SecItemImport(bytes as CFData, archive.lastPathComponent as CFString, &format, &type, [], &parameters, keychain, nil)
    }
    guard status == errSecSuccess else {
        let message = SecCopyErrorMessageString(status, nil) as String? ?? String(status)
        throw NSError(domain: "Import signing identity", code: Int(status), userInfo: [NSLocalizedDescriptionKey: message])
    }
}
do { try restore() } catch { fputs(error.localizedDescription + "\n", stderr); exit(1) }
