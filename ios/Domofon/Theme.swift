import SwiftUI

// Спокойная палитра в тон панели администратора
enum Theme {
    static let bg = Color(red: 0.05, green: 0.055, blue: 0.10)
    static let card = Color.white.opacity(0.07)
    static let line = Color.white.opacity(0.12)
    static let muted = Color.white.opacity(0.6)
    static let good = Color(red: 0.36, green: 0.80, blue: 0.62)
    static let bad = Color(red: 0.93, green: 0.45, blue: 0.50)
    static let warn = Color(red: 0.92, green: 0.75, blue: 0.40)

    static let indigo = [Color(red: 0.36, green: 0.34, blue: 0.70), Color(red: 0.28, green: 0.40, blue: 0.68)]
    static let green = [Color(red: 0.18, green: 0.46, blue: 0.40), Color(red: 0.23, green: 0.55, blue: 0.47)]
    static let slate = [Color(red: 0.24, green: 0.27, blue: 0.40), Color(red: 0.20, green: 0.24, blue: 0.36)]
}

struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .opacity(configuration.isPressed ? 0.9 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct Background: View {
    var body: some View {
        ZStack {
            Theme.bg
            Circle().fill(Color(red: 0.36, green: 0.33, blue: 0.75)).frame(width: 340, height: 340)
                .blur(radius: 90).opacity(0.45).offset(x: -130, y: -300)
            Circle().fill(Color(red: 0.20, green: 0.50, blue: 0.62)).frame(width: 360, height: 360)
                .blur(radius: 100).opacity(0.35).offset(x: 150, y: 330)
        }
        .ignoresSafeArea()
    }
}
