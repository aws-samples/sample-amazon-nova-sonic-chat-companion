import SwiftUI

/// Error / warning toasts, newest at the bottom.
struct NoticeOverlay: View {
    @Bindable var notices: NoticeCenter

    var body: some View {
        VStack(alignment: .trailing, spacing: 8) {
            ForEach(notices.notices) { notice in
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: icon(for: notice.severity))
                        .foregroundStyle(tint(for: notice.severity))
                    Text(notice.message)
                        .font(.callout)
                        .foregroundStyle(Theme.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    Button {
                        notices.dismiss(notice.id)
                    } label: {
                        Image(systemName: "xmark").font(.caption)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(Theme.mutedForeground)
                    .accessibilityLabel("Dismiss")
                }
                .padding(12)
                .frame(maxWidth: 380, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 10).fill(Theme.card.opacity(0.95)))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(tint(for: notice.severity).opacity(0.5)))
                .shadow(color: .black.opacity(0.3), radius: 10)
                .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .padding(16)
        .animation(.spring(duration: 0.3), value: notices.notices)
    }

    private func icon(for severity: NoticeCenter.Severity) -> String {
        switch severity {
        case .error: return "exclamationmark.octagon.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .info: return "info.circle.fill"
        }
    }

    private func tint(for severity: NoticeCenter.Severity) -> Color {
        switch severity {
        case .error: return Theme.destructive
        case .warning: return Theme.warning
        case .info: return Theme.primary
        }
    }
}

/// Compact protocol event log, shown when debug mode is on.
struct DebugOverlay: View {
    @Bindable var log: DebugLog

    var body: some View {
        if !log.events.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(log.events.suffix(12)) { event in
                    HStack(spacing: 6) {
                        Text(event.time, format: .dateTime.hour().minute().second())
                            .foregroundStyle(Theme.mutedForeground)
                        Text(event.role).bold()
                        Text(event.label)
                        if let detail = event.detail { Text(detail).foregroundStyle(Theme.primary) }
                    }
                }
            }
            .font(.caption2.monospaced())
            .foregroundStyle(Theme.foreground)
            .padding(8)
            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.card.opacity(0.85)))
            .padding(12)
            .allowsHitTesting(false)
        }
    }
}
