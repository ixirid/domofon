import SwiftUI

struct SettingsView: View {
    @EnvironmentObject var model: Model
    @Environment(\.presentationMode) private var presentation
    @State private var status = ""
    @State private var statusOK = false
    @State private var checking = false

    var body: some View {
        ZStack {
            Background()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Text("Настройки").font(.system(size: 26, weight: .bold)).foregroundColor(.white)
                        Spacer()
                        Button("Готово") { presentation.wrappedValue.dismiss() }
                            .foregroundColor(Theme.muted)
                    }

                    Text("Проще всего: в панели откройте «Ещё», затем «Приложение для iPhone» и наведите камеру iPhone на QR-код. Адрес и ключ заполнятся сами.")
                        .font(.system(size: 13))
                        .foregroundColor(Theme.muted)

                    Text("Адрес сервера").font(.system(size: 13)).foregroundColor(Theme.muted)
                    TextField("http://192.168.1.10:3001", text: $model.url)
                        .field()
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .disableAutocorrection(true)

                    Text("Ключ приложения").font(.system(size: 13)).foregroundColor(Theme.muted)
                    SecureField("Ключ из панели", text: $model.key)
                        .field()
                        .textInputAutocapitalization(.never)
                        .disableAutocorrection(true)

                    BigButton(title: "Проверить подключение", colors: Theme.green, busy: checking) {
                        Task {
                            checking = true
                            let r = await model.check()
                            status = r.1
                            statusOK = r.0
                            checking = false
                        }
                    }
                    .padding(.top, 4)

                    if !status.isEmpty {
                        Text(status)
                            .font(.system(size: 14))
                            .foregroundColor(statusOK ? Theme.good : Theme.bad)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background((statusOK ? Theme.good : Theme.bad).opacity(0.12))
                            .cornerRadius(14)
                    }

                    Button(action: {
                        model.url = ""
                        model.key = ""
                        model.forgetBinding()
                        status = ""
                        Task { await model.refresh() }
                    }) {
                        Text("Забыть сервер").foregroundColor(Theme.bad).font(.system(size: 15))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 12)
                    }

                    Text("Ключ хранится только на этом телефоне. Приложение не следит за метками в фоне: чтение включается только по нажатию на «Открыть» или «Добавить».")
                        .font(.system(size: 12))
                        .foregroundColor(Theme.muted)
                }
                .padding(20)
            }
        }
        .resultOverlay()
    }
}
