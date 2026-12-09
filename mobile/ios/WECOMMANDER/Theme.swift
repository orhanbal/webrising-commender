import SwiftUI
import UIKit

/// WECOMMANDER's own dark look, the same as the Android app.
enum Brand {
    static let background = Color(red: 0.043, green: 0.051, blue: 0.067)   // #0B0D11
    static let surface = Color(red: 0.075, green: 0.086, blue: 0.110)      // #13161C
    static let surfaceHigh = Color(red: 0.102, green: 0.118, blue: 0.149)  // #1A1E26
    static let stroke = Color(red: 0.165, green: 0.188, blue: 0.235)       // #2A303C
    static let accent = Color(red: 0.376, green: 0.804, blue: 1.0)         // #60CDFF
    static let success = Color(red: 0.290, green: 0.871, blue: 0.502)      // #4ADE80
    static let warning = Color(red: 0.984, green: 0.749, blue: 0.141)      // #FBBF24
    static let danger = Color(red: 1.0, green: 0.420, blue: 0.478)         // #FF6B7A
    static let code = Color(red: 0.804, green: 0.933, blue: 1.0)           // #CDEEFF

    /// Tab and navigation bars in the same colours as the screens.
    static func applyBars() {
        let surface = UIColor(red: 0.075, green: 0.086, blue: 0.110, alpha: 1)
        let background = UIColor(red: 0.043, green: 0.051, blue: 0.067, alpha: 1)
        let tab = UITabBarAppearance()
        tab.configureWithOpaqueBackground()
        tab.backgroundColor = surface
        UITabBar.appearance().standardAppearance = tab
        UITabBar.appearance().scrollEdgeAppearance = tab
        let nav = UINavigationBarAppearance()
        nav.configureWithOpaqueBackground()
        nav.backgroundColor = background
        nav.shadowColor = .clear
        UINavigationBar.appearance().standardAppearance = nav
        UINavigationBar.appearance().scrollEdgeAppearance = nav
        UINavigationBar.appearance().compactAppearance = nav
    }
}

extension View {
    /// Lists and forms on the brand background, rows on its raised surface.
    func brandScreen() -> some View {
        scrollContentBackground(.hidden).background(Brand.background)
    }

    func brandRow() -> some View {
        listRowBackground(Brand.surfaceHigh)
    }
}
