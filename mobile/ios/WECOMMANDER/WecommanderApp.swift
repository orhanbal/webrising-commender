import SwiftUI

@main
struct WecommanderApp: App {
    init() { Brand.applyBars() }

    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .preferredColorScheme(.dark)
                .tint(Brand.accent)
                .background(Brand.background.ignoresSafeArea())
                // The language can change in Settings: draw everything again.
                .id(model.language)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.resume() } else if phase == .background { model.pause() }
        }
    }
}
