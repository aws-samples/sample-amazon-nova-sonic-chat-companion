import SwiftUI

extension Color {
    /// CSS-style HSL (hue in degrees, saturation and lightness in percent).
    init(hsl hue: Double, _ saturation: Double, _ lightness: Double, opacity: Double = 1) {
        let s = saturation / 100, l = lightness / 100
        let chroma = (1 - abs(2 * l - 1)) * s
        let h = hue / 60
        let x = chroma * (1 - abs(h.truncatingRemainder(dividingBy: 2) - 1))
        let (r, g, b): (Double, Double, Double) = switch h {
        case ..<1: (chroma, x, 0)
        case ..<2: (x, chroma, 0)
        case ..<3: (0, chroma, x)
        case ..<4: (0, x, chroma)
        case ..<5: (x, 0, chroma)
        default: (chroma, 0, x)
        }
        let m = l - chroma / 2
        self.init(.sRGB, red: r + m, green: g + m, blue: b + m, opacity: opacity)
    }

    init(rgb red: Double, _ green: Double, _ blue: Double, opacity: Double = 1) {
        self.init(.sRGB, red: red / 255, green: green / 255, blue: blue / 255, opacity: opacity)
    }
}

/// The midnight palette of the web `.voice-experience` theme.
enum Theme {
    static let background = Color(hsl: 195, 35, 7)
    static let foreground = Color(hsl: 160, 22, 92)
    static let card = Color(hsl: 195, 28, 10)
    static let secondary = Color(hsl: 190, 20, 16)
    static let muted = Color(hsl: 190, 18, 16)
    static let mutedForeground = Color(hsl: 165, 12, 69)
    static let primary = Color(hsl: 160, 48, 77)
    static let primaryForeground = Color(hsl: 195, 35, 9)
    static let border = Color(hsl: 185, 20, 22)
    static let destructive = Color(hsl: 0, 72, 58)
    static let warning = Color(hsl: 38, 92, 60)

    static let organicBase = Color(rgb: 8, 14, 21)
    static let organicSage = Color(rgb: 15, 43, 36)
    static let organicBlue = Color(rgb: 19, 30, 53)
    static let organicSand = Color(rgb: 49, 29, 35)

    static func transcript(_ size: CGFloat = 18) -> Font {
        .system(size: size, weight: .light)
    }
}
