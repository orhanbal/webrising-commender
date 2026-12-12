import CenterCore
import SwiftUI

/// Yeniden başlat / Kapat: the person types the exact name (the button stays
/// off until it matches) and may set a delay; the click is the approval.
struct MachinePowerSheet: View {
    @ObservedObject var app: AppModel
    let subject: ServerSubject
    let action: PowerAction
    let close: () -> Void
    @State private var typed = ""
    @State private var delay = String(MachinePower.defaultDelay)
    @State private var sending = false
    @State private var error: String?

    private var ready: Bool {
        !sending && MachinePower.confirmMatches(typed, subject.name) && MachinePower.parseDelay(delay) != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(MachinePower.title(action, name: subject.name)).font(.headline)
            Text(MachinePower.warning(action)).fixedSize(horizontal: false, vertical: true)
            Text(MachinePower.prompt(name: subject.name)).font(.callout.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)
            TextField(subject.name, text: $typed)
                .textFieldStyle(.roundedBorder)
                .disableAutocorrection(true)
            HStack(spacing: 8) {
                Text(MachinePower.delayLabel).font(.callout)
                TextField("5", text: $delay).textFieldStyle(.roundedBorder).frame(width: 70)
            }
            if let error {
                Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button(L.t("Vazgeç"), role: .cancel) { close() }
                    .keyboardShortcut(.cancelAction)
                Button(MachinePower.buttonText(action), role: .destructive) { Task { await send() } }
                    .disabled(!ready)
            }
        }
        .padding(20)
        .frame(width: 440)
    }

    private func send() async {
        guard let seconds = MachinePower.parseDelay(delay), let token = app.token else {
            error = L.t("Önce oturum aç.")
            return
        }
        sending = true
        defer { sending = false }
        do {
            _ = try await app.gateway.power(token: token, subject: subject, action: action, confirmName: typed,
                                            delaySeconds: seconds)
            close()
        } catch {
            self.error = MachinePower.errorText(error)
        }
    }
}
