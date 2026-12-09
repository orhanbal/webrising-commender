import Foundation
import LocalAuthentication

/// Face ID, Touch ID or the passcode before an approval, when the setting is on.
enum Biometrics {
    static func confirm(_ reason: String) async -> Bool {
        let context = LAContext()
        var error: NSError?
        // Without a passcode there is nothing to ask; the phone itself is unprotected.
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return true }
        return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
    }
}
