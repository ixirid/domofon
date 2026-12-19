import SwiftUI

// Квадратная кнопка
struct Tile: View {
    let title: String
    let subtitle: String
    let icon: String
    let colors: [Color]
    var disabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .fill(LinearGradient(colors: colors, startPoint: .topLeading, endPoint: .bottomTrailing))
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
                VStack(alignment: .leading, spacing: 2) {
                    Image(systemName: icon)
                        .font(.system(size: 34, weight: .semibold))
                    Spacer()
                    Text(title).font(.system(size: 18, weight: .bold))
                    Text(subtitle).font(.system(size: 12)).opacity(0.75)
                }
                .foregroundColor(.white)
                .padding(16)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
            .aspectRatio(1, contentMode: .fit)
            .opacity(disabled ? 0.55 : 1)
        }
        .buttonStyle(PressStyle())
        .disabled(disabled)
    }
}

// Квадрат со статусом сервера
struct StatusTile: View {
    @EnvironmentObject var model: Model

    private var lines: [String] {
        guard model.isConfigured else { return ["Не подключено", "Откройте настройки"] }
        guard model.online, let s = model.server else { return ["Нет связи", "Нажмите, чтобы проверить"] }
        let door = s.locked ? "заблокирована" : (s.doorOpen ? "открыта" : "закрыта")
        return ["На связи", "Дверь \(door)", "Карт: \(s.cards)"]
    }

    private var dot: Color {
        if !model.isConfigured { return Theme.warn }
        return model.online ? Theme.good : Theme.bad
    }

    var body: some View {
        Button(action: { Task { await model.refresh() } }) {
            ZStack {
                RoundedRectangle(cornerRadius: 26, style: .continuous).fill(Theme.card)
                RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(Theme.line, lineWidth: 1)
                VStack(alignment: .leading, spacing: 3) {
                    Circle().fill(dot).frame(width: 14, height: 14)
                        .shadow(color: dot.opacity(0.8), radius: 6)
                    Spacer()
                    ForEach(Array(lines.enumerated()), id: \.offset) { i, l in
                        Text(l)
                            .font(.system(size: i == 0 ? 18 : 13, weight: i == 0 ? .bold : .regular))
                            .foregroundColor(i == 0 ? .white : Theme.muted)
                            .lineLimit(2)
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
            .aspectRatio(1, contentMode: .fit)
        }
        .buttonStyle(PressStyle())
    }
}

struct FieldStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .padding(14)
            .background(Theme.card)
            .cornerRadius(14)
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
            .foregroundColor(.white)
    }
}

extension View {
    func field() -> some View { modifier(FieldStyle()) }
}

struct BigButton: View {
    let title: String
    var colors: [Color] = Theme.indigo
    var busy = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                if busy { ProgressView().progressViewStyle(CircularProgressViewStyle(tint: .white)) }
                Text(title).font(.system(size: 17, weight: .bold))
            }
            .foregroundColor(.white)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 16)
            .background(LinearGradient(colors: colors, startPoint: .topLeading, endPoint: .bottomTrailing))
            .cornerRadius(18)
        }
        .buttonStyle(PressStyle())
        .disabled(busy)
    }
}

// Результат: большой квадрат по центру, закрывается сам или по нажатию
struct ResultOverlay: ViewModifier {
    @EnvironmentObject var model: Model

    func body(content: Content) -> some View {
        content.overlay(
            Group {
                if let r = model.result {
                    ZStack {
                        Color.black.opacity(0.55).ignoresSafeArea()
                            .onTapGesture { model.result = nil }
                        VStack(spacing: 12) {
                            Image(systemName: r.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                .font(.system(size: 64))
                                .foregroundColor(r.ok ? Theme.good : Theme.bad)
                            Text(r.title).font(.system(size: 22, weight: .bold)).foregroundColor(.white)
                            Text(r.text).font(.system(size: 15)).foregroundColor(Theme.muted)
                                .multilineTextAlignment(.center)
                        }
                        .padding(24)
                        .frame(maxWidth: 300)
                        .background(RoundedRectangle(cornerRadius: 30, style: .continuous).fill(Color(red: 0.11, green: 0.12, blue: 0.19)))
                        .overlay(RoundedRectangle(cornerRadius: 30, style: .continuous).stroke(Theme.line, lineWidth: 1))
                        .onTapGesture { model.result = nil }
                    }
                    .transition(.opacity)
                    .onAppear {
                        let id = r.id
                        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                            if model.result?.id == id { model.result = nil }
                        }
                    }
                }
            }
            .animation(.easeOut(duration: 0.18), value: model.result?.id)
        )
    }
}

extension View {
    func resultOverlay() -> some View { modifier(ResultOverlay()) }
}
