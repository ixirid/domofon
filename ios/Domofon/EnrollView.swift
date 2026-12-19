import SwiftUI

struct EnrollView: View {
    @EnvironmentObject var model: Model
    @Environment(\.presentationMode) private var presentation
    @State private var name = ""
    @State private var limit = ""

    var body: some View {
        ZStack {
            Background()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        Text("Добавить карту").font(.system(size: 26, weight: .bold)).foregroundColor(.white)
                        Spacer()
                        Button("Готово") { presentation.wrappedValue.dismiss() }
                            .foregroundColor(Theme.muted)
                    }

                    if model.server?.cardEnroll == true {
                        info("Панель ждёт метку. Имя вводить не нужно: просто считайте карту.", color: Theme.good)
                    } else {
                        info("Введите имя и считайте карту. Она сразу появится в списке панели. Или нажмите «С телефона» в панели и считайте карту здесь.", color: Theme.muted)
                    }

                    Text("Имя").font(.system(size: 13)).foregroundColor(Theme.muted)
                    TextField("Например: Иван, брелок", text: $name)
                        .field()
                        .disableAutocorrection(true)

                    Text("Лимит проходов (0 = без лимита)").font(.system(size: 13)).foregroundColor(Theme.muted)
                    TextField("0", text: $limit)
                        .field()
                        .keyboardType(.numberPad)

                    BigButton(title: "Считать метку", busy: model.busy) {
                        Task {
                            let n = Int(limit.trimmingCharacters(in: .whitespaces)) ?? 0
                            if await model.enroll(name: name, maxUses: max(0, n)) {
                                presentation.wrappedValue.dismiss()
                            }
                        }
                    }
                    .padding(.top, 6)

                    Text("iPhone читает не все карты. Обычные брелки и карты с чипом NTAG или MIFARE Ultralight подходят. Дешёвые карты MIFARE Classic и метки 125 кГц (EM-Marine) iPhone не видит.")
                        .font(.system(size: 12))
                        .foregroundColor(Theme.muted)
                        .padding(.top, 4)
                }
                .padding(20)
            }
        }
        .resultOverlay()
        .task { await model.refresh() }
    }

    private func info(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.system(size: 13))
            .foregroundColor(color)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(color.opacity(0.12))
            .cornerRadius(14)
    }
}
