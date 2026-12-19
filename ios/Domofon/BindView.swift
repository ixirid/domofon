import SwiftUI

struct BindView: View {
    @EnvironmentObject var model: Model
    @Environment(\.presentationMode) private var presentation
    @State private var code = ""

    var body: some View {
        ZStack {
            Background()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Text("Привязать отпечаток").font(.system(size: 26, weight: .bold)).foregroundColor(.white)
                        Spacer()
                        Button("Готово") { presentation.wrappedValue.dismiss() }
                            .foregroundColor(Theme.muted)
                    }

                    Text("В панели у нужной карты нажмите кнопку с отпечатком: появится код на 10 минут. Введите его здесь и подтвердите \(Biometric.title).")
                        .font(.system(size: 13))
                        .foregroundColor(Theme.muted)

                    if model.bioBound {
                        Text("Сейчас привязано: \(model.bioName.isEmpty ? "карта" : "«" + model.bioName + "»"). Новая привязка заменит её.")
                            .font(.system(size: 13))
                            .foregroundColor(Theme.warn)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.warn.opacity(0.12))
                            .cornerRadius(14)
                    }

                    Text("Код привязки").font(.system(size: 13)).foregroundColor(Theme.muted)
                    TextField("6 цифр", text: $code)
                        .field()
                        .keyboardType(.numberPad)

                    BigButton(title: "Привязать", busy: model.busy) {
                        Task {
                            if await model.bindFingerprint(code: code) {
                                presentation.wrappedValue.dismiss()
                            }
                        }
                    }
                    .padding(.top, 4)

                    Text("Телефон не различает пальцы: войти сможет любой, чей отпечаток добавлен в этот iPhone. Если отпечатки на телефоне изменятся, привязку нужно сделать заново. Лимиты и срок действия берутся от карты.")
                        .font(.system(size: 12))
                        .foregroundColor(Theme.muted)
                }
                .padding(20)
            }
        }
        .resultOverlay()
    }
}
