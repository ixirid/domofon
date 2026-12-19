import SwiftUI

struct ContentView: View {
    @EnvironmentObject var model: Model

    @State private var showHidden = false

    private let columns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]

    var body: some View {
        ZStack {
            Background()
            ScrollView(showsIndicators: false) {
            VStack(spacing: 18) {
                header
                if !model.isConfigured {
                    Button(action: { model.showSettings = true }) {
                        HStack {
                            Image(systemName: "link")
                            Text("Подключитесь к серверу: наведите камеру на QR-код в панели")
                                .font(.system(size: 13))
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 0)
                        }
                        .foregroundColor(Theme.warn)
                        .padding(12)
                        .background(Theme.warn.opacity(0.12))
                        .cornerRadius(16)
                    }
                    .buttonStyle(PressStyle())
                }
                LazyVGrid(columns: columns, spacing: 14) {
                    Tile(title: "Открыть", subtitle: "Приложить карту", icon: "wave.3.right",
                         colors: Theme.green, disabled: model.busy) {
                        Task { await model.openDoor() }
                    }
                    Tile(title: "Добавить", subtitle: "Новая карта", icon: "plus.circle.fill",
                         colors: Theme.indigo, disabled: model.busy) {
                        if model.isConfigured { model.showEnroll = true } else { model.showSettings = true }
                    }
                    Tile(title: "Настройки", subtitle: "Адрес и ключ", icon: "gearshape.fill",
                         colors: Theme.slate) {
                        model.showSettings = true
                    }
                    StatusTile()
                }
                hiddenSection
                Text("Метка читается только после нажатия")
                    .font(.system(size: 12))
                    .foregroundColor(Theme.muted)
            }
            .padding(.horizontal, 18)
            .padding(.top, 10)
            .padding(.bottom, 12)
            }
        }
        .resultOverlay()
        .sheet(isPresented: $model.showSettings) {
            SettingsView().environmentObject(model)
        }
        .sheet(isPresented: $model.showEnroll) {
            EnrollView().environmentObject(model)
        }
        .sheet(isPresented: $model.showBind) {
            BindView().environmentObject(model)
        }
        .alert(item: $model.pairRequest) { req in
            Alert(
                title: Text("Подключить к серверу?"),
                message: Text(req.url),
                primaryButton: .default(Text("Подключить")) { model.applyPair(req) },
                secondaryButton: .cancel(Text("Отмена"))
            )
        }
        .task { await model.refresh() }
    }

    private var header: some View {
        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(LinearGradient(colors: Theme.indigo, startPoint: .topLeading, endPoint: .bottomTrailing))
                Image(systemName: "lock.open.fill").foregroundColor(.white)
            }
            .frame(width: 40, height: 40)
            VStack(alignment: .leading, spacing: 0) {
                Text("Домофон").font(.system(size: 22, weight: .bold)).foregroundColor(.white)
                Text("NFC-карты").font(.system(size: 12)).foregroundColor(Theme.muted)
            }
            Spacer()
            if model.busy { ProgressView().progressViewStyle(CircularProgressViewStyle(tint: .white)) }
        }
    }

    // Скрытые функции: появляются по нажатию на кнопку внизу
    private var hiddenSection: some View {
        VStack(spacing: 12) {
            Button(action: { withAnimation(.easeOut(duration: 0.2)) { showHidden.toggle() } }) {
                HStack(spacing: 6) {
                    Image(systemName: showHidden ? "chevron.down" : "chevron.up")
                    Text(showHidden ? "Скрыть" : "Скрытые")
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(Theme.muted)
                .padding(.vertical, 8)
                .padding(.horizontal, 16)
                .background(Theme.card)
                .cornerRadius(20)
            }
            .buttonStyle(PressStyle())

            if showHidden {
                LazyVGrid(columns: columns, spacing: 14) {
                    Tile(title: "По отпечатку", subtitle: model.bioBound ? (model.bioName.isEmpty ? "Открыть дверь" : model.bioName) : "Не привязан",
                         icon: "touchid", colors: Theme.green, disabled: model.busy) {
                        Task { await model.openWithFingerprint() }
                    }
                    if model.bioBound {
                        Tile(title: "Отвязать", subtitle: "Убрать с телефона", icon: "xmark.circle.fill",
                             colors: Theme.slate, disabled: model.busy) {
                            model.unbindFingerprint()
                        }
                    } else {
                        Tile(title: "Привязать", subtitle: "Отпечаток к карте", icon: "person.badge.plus",
                             colors: Theme.indigo, disabled: model.busy) {
                            if model.isConfigured { model.showBind = true } else { model.showSettings = true }
                        }
                    }
                }
                .transition(.opacity)
            }
        }
    }
}
