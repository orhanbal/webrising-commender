import CenterCore
import SwiftUI

/// Yeniden başlat / Kapat on the iPhone: the person types the exact name (the
/// button stays off until it matches) and may set a delay; the tap is the approval.
struct MachinePowerView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let subject: ServerSubject
    let action: PowerAction
    @State private var typed = ""
    @State private var delay = String(MachinePower.defaultDelay)
    @State private var sending = false
    @State private var error: String?

    private var ready: Bool {
        !sending && MachinePower.confirmMatches(typed, subject.name) && MachinePower.parseDelay(delay) != nil
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(MachinePower.warning(action)).font(.callout)
                }
                Section {
                    TextField(subject.name, text: $typed)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                } header: {
                    Text(MachinePower.prompt(name: subject.name))
                }
                Section {
                    TextField("5", text: $delay).keyboardType(.numberPad)
                } header: {
                    Text(MachinePower.delayLabel)
                }
                if let error {
                    Section { Text(error).foregroundStyle(Brand.danger) }
                }
                Section {
                    Button(role: .destructive) {
                        Task { await send() }
                    } label: {
                        if sending { ProgressView() } else { Text(MachinePower.buttonText(action)) }
                    }
                    .disabled(!ready)
                }
            }
            .navigationTitle(MachinePower.title(action, name: subject.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L.t("Vazgeç")) { dismiss() }
                }
            }
        }
    }

    private func send() async {
        guard let seconds = MachinePower.parseDelay(delay), let token = model.token else {
            error = L.t("Önce oturum aç.")
            return
        }
        sending = true
        defer { sending = false }
        do {
            _ = try await model.gateway.power(token: token, subject: subject, action: action, confirmName: typed,
                                              delaySeconds: seconds)
            dismiss()
        } catch {
            self.error = MachinePower.errorText(error)
        }
    }
}
