import SwiftUI

@main
struct DomofonApp: App {
    @StateObject private var model = Model()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(model)
                .preferredColorScheme(.dark)
                .onOpenURL { url in model.handleLink(url) }
        }
    }
}
