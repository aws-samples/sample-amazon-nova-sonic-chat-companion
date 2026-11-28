import SwiftUI

/// Quiet, slowly drifting watercolor washes behind the voice experience.
struct OrganicBackground: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var washDrift = false
    @State private var ribbonDrift = false

    var body: some View {
        GeometryReader { proxy in
            let size = proxy.size
            ZStack {
                Theme.organicBase

                wash
                    .frame(width: size.width * 1.24, height: size.height * 1.24)
                    .scaleEffect(washDrift ? 1.08 : 1.03)
                    .rotationEffect(.degrees(washDrift ? 3 : -3))
                    .offset(x: size.width * (washDrift ? 0.02 : -0.01), y: size.height * (washDrift ? 0.02 : -0.01))

                RoundedRectangle(cornerRadius: size.width * 0.5, style: .continuous)
                    .fill(LinearGradient(
                        colors: [Theme.organicSage.opacity(0.35), Theme.organicBlue.opacity(0.08), Theme.organicSand.opacity(0.35)],
                        startPoint: .topLeading, endPoint: .bottomTrailing))
                    .frame(width: size.width * 1.4, height: size.height)
                    .blur(radius: 36)
                    .rotationEffect(.degrees(ribbonDrift ? 5 : -7))
                    .offset(x: size.width * (ribbonDrift ? 0.03 : -0.02),
                            y: size.height * (ribbonDrift ? 0.43 : 0.48))
            }
            .frame(width: size.width, height: size.height)
            .clipped()
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 38).repeatForever(autoreverses: true)) { washDrift = true }
            withAnimation(.easeInOut(duration: 49).repeatForever(autoreverses: true)) { ribbonDrift = true }
        }
    }

    private var wash: some View {
        ZStack {
            EllipticalGradient(colors: [Theme.organicSage.opacity(0.7), .clear],
                               center: UnitPoint(x: 0.12, y: 0.28), endRadiusFraction: 0.75)
            EllipticalGradient(colors: [Theme.organicBlue.opacity(0.6), .clear],
                               center: UnitPoint(x: 0.92, y: 0.48), endRadiusFraction: 0.75)
            EllipticalGradient(colors: [Theme.organicSand.opacity(0.8), .clear],
                               center: UnitPoint(x: 0.48, y: 1.08), endRadiusFraction: 0.85)
        }
    }
}
