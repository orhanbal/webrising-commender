import AppKit
import CenterCore
import SwiftUI

/// The menu bar item's small popover: the requests waiting for an answer in
/// plain language with Hayır / Evet, yap (the same decision as everywhere),
/// or "Her şey yolunda"; at the bottom how things are and "Uygulamayı aç".
/// Everything else lives in the main window.
struct MenuBarPopover: View {
    @ObservedObject var app: AppModel
    @ObservedObject var alerts: AlertMonitor
    /// Opens the main window on a page (nil: where it was).
    let go: (String?) -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(14)
            content
                .padding(.horizontal, 14)
                .padding(.bottom, 12)
            Divider()
            footer.padding(.horizontal, 14).padding(.vertical, 10)
        }
        .frame(width: 380)
    }

    private var header: some View {
        HStack(spacing: 10) {
            if let image = NSImage(named: scheme == .dark ? "wordmark-light-text" : "wordmark-dark-text") {
                Image(nsImage: image).resizable().scaledToFit().frame(height: 14)
                    .accessibilityLabel("WECOMMANDER")
            } else {
                Text("WECOMMANDER").font(.headline)
            }
            Spacer()
            if app.phase == .signedIn && !app.pending.isEmpty {
                Text(L.f("{0} onay bekliyor", app.pending.count))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 9).padding(.vertical, 3)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch app.phase {
        case .signedOut, .linking:
            VStack(alignment: .leading, spacing: 10) {
                Text(app.phase == .linking ? L.t("Tarayıcıda onayla") : L.t("Oturum açılmadı")).font(.title3.weight(.semibold))
                Text(L.t("Bu Mac tüm cihazlarındaki onay isteklerini bildirim olarak alır; onaylar, reddeder ve otonom modu yönetirsin. Şifren bu uygulamaya girmez: oturumu tarayıcıda açarsın."))
                    .font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                feature(.approvals, L.t("Yapay zekâ önemli bir şey yapmadan önce senden izin ister."))
                feature(.notification, L.t("İstekler bildirim olarak gelir; “Evet” ya da “Hayır” dersin."))
                feature(.monitor, L.t("Cihazlarının durumu tek bakışta."))
                Button {
                    go(ServersView.signInPage)
                } label: {
                    Label(app.phase == .linking ? L.t("Uygulamayı aç") : L.t("Oturum aç…"), icon: .signIn).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
            }
        case .signedIn:
            if app.pending.isEmpty {
                HStack(spacing: 10) {
                    WCIcon(.check, size: 22).foregroundStyle(.green).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L.t("Her şey yolunda")).font(.headline)
                        Text(L.t("Şu an onayını bekleyen bir şey yok.")).font(.callout).foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 6)
            } else {
                ScrollView {
                    VStack(spacing: 10) {
                        ForEach(app.pending.prefix(3)) { item in
                            PlainApprovalCard(app: app, item: item, compact: true)
                        }
                    }
                }
                .frame(maxHeight: 440)
                if app.pending.count > 3 {
                    Button(L.f("Tümünü gör ({0})", app.pending.count)) { go(ServersView.approvalsPage) }
                        .buttonStyle(.link)
                        .padding(.top, 6)
                }
            }
        }
    }

    private func feature(_ icon: WCIconName, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            WCIcon(icon, size: 16).foregroundStyle(Color.accentColor).accessibilityHidden(true)
            Text(text).font(.callout).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The worst thing first, in a few words.
    private var status: (text: String, color: Color) {
        if app.phase != .signedIn { return (L.t("Oturum açılmadı"), .secondary) }
        if let error = app.error { return (error, .red) }
        if !app.autonomy.isEmpty { return (L.f("Otonom mod açık: {0} cihaz", app.autonomy.count), .orange) }
        if app.agent?.state == .stopped { return (L.t("Bu Mac'teki ajan çalışmıyor"), .red) }
        if alerts.openCount > 0 { return (L.f("{0} açık alarm", alerts.openCount), .orange) }
        if app.notificationsBlocked { return (L.t("macOS bildirimleri kapalı"), .orange) }
        return (L.t("Her şey yolunda"), .green)
    }

    private var footer: some View {
        let current = status
        return HStack(spacing: 8) {
            Circle().fill(current.color).frame(width: 8, height: 8).accessibilityHidden(true)
            Text(current.text).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 8)
            Button { go(nil) } label: { Label(L.t("Uygulamayı aç"), icon: .openWindow) }
                .controlSize(.small)
        }
    }
}
