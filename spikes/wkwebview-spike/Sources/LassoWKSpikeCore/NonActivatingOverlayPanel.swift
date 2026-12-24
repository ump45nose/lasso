import AppKit
import Foundation

public struct NonActivatingPanelReport: Codable, Sendable {
    public let frontmostPIDBeforeShow: Int32
    public let frontmostPIDAfterShow: Int32
    public let frontmostPIDAfterButtonClick: Int32
    public let appRemainedInactiveThroughout: Bool
    public let panelCanBecomeKey: Bool
    public let panelCanBecomeMain: Bool
    public let transparentMarginHitTestIsNil: Bool
    public let roundedCornerCutoutHitTestIsNil: Bool
    public let pillCenterHitTestMatchedButton: Bool
    public let transparentMarginPixelAlpha: Double
    public let roundedCornerCutoutPixelAlpha: Double
    public let pillCenterPixelAlpha: Double
    public let buttonAcceptsFirstMouse: Bool
    public let buttonActionFiredCount: Int
}

/// Non-activating borderless transparent `NSPanel` replacing Electron's `BrowserWindow` + `LassoActionBarShieldView`
/// (`src/main/action-bar.ts:120-159`, `src/main/island.ts:616-620`, `native/capture-ax.mm:3172-3191`).
@MainActor
public final class LassoNonActivatingPanel: NSPanel {
    public override var canBecomeKey: Bool { false }
    public override var canBecomeMain: Bool { false }

    public init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        // Set `isFloatingPanel` BEFORE `level` (`setFloatingPanel(true)` resets level to `.floating` — see capture-ax.mm:3180)
        isFloatingPanel = true
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.screenSaverWindow)) + 2)
        becomesKeyOnlyIfNeeded = true
        hidesOnDeactivate = false
        acceptsMouseMovedEvents = true
        isReleasedWhenClosed = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    }
}

/// Interactive pill button supporting `acceptsFirstMouse` without activating `NSApp`.
@MainActor
public final class FirstMousePillButtonView: NSView {
    public var title: String
    public var cornerRadius: CGFloat = 24.0
    public private(set) var clickCount: Int = 0
    public var onClick: (() -> Void)?

    public init(frame frameRect: NSRect, title: String) {
        self.title = title
        super.init(frame: frameRect)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    public func containsMaskPoint(_ localPoint: NSPoint) -> Bool {
        let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
        return path.contains(localPoint)
    }

    public override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard containsMaskPoint(local) else { return nil }
        return self
    }

    public override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds, xRadius: cornerRadius, yRadius: cornerRadius)
        // Terracotta / ink pill surface inspired by Lasso tokens
        NSColor(deviceRed: 0.14, green: 0.13, blue: 0.12, alpha: 0.96).setFill()
        path.fill()

        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .medium),
            .foregroundColor: NSColor(deviceRed: 0.96, green: 0.95, blue: 0.92, alpha: 1.0)
        ]
        let attrStr = NSAttributedString(string: title, attributes: attrs)
        let textSize = attrStr.size()
        let textOrigin = NSPoint(
            x: (bounds.width - textSize.width) / 2.0,
            y: (bounds.height - textSize.height) / 2.0
        )
        attrStr.draw(at: textOrigin)
    }

    public override func mouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        guard containsMaskPoint(local) else { return }
        clickCount += 1
        onClick?()
    }
}

/// Transparent root container whose `hitTest(_:)` returns `nil` everywhere outside opaque/interactive subviews,
/// guaranteeing exact pixel/shape-level passthrough in both AppKit responder routing and WindowServer (`alpha == 0`).
@MainActor
public final class PassthroughOverlayContainerView: NSView {
    public let pillButton: FirstMousePillButtonView

    public init(frame frameRect: NSRect, pillRect: NSRect, title: String = "Lasso Action · 译 / 问") {
        self.pillButton = FirstMousePillButtonView(frame: pillRect, title: title)
        super.init(frame: frameRect)
        addSubview(pillButton)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override var isOpaque: Bool { false }

    public override func hitTest(_ point: NSPoint) -> NSView? {
        let local = superview != nil ? convert(point, from: superview) : point
        guard bounds.contains(local) else { return nil }
        for subview in subviews.reversed() where !subview.isHidden && subview.alphaValue > 0.01 {
            if let hit = subview.hitTest(local) {
                return hit
            }
        }
        return nil
    }

    /// Renders the view into an RGBA bitmap and reads the exact pixel alpha (`0.0 ... 1.0`) at `localPoint`,
    /// verifying that WindowServer sees `alpha == 0.0` (transparent click-through) outside the rounded pill.
    public func renderedAlpha(at localPoint: NSPoint) -> Double {
        let w = Int(bounds.width)
        let h = Int(bounds.height)
        guard w > 0, h > 0,
              let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil,
                pixelsWide: w,
                pixelsHigh: h,
                bitsPerSample: 8,
                samplesPerPixel: 4,
                hasAlpha: true,
                isPlanar: false,
                colorSpaceName: .deviceRGB,
                bytesPerRow: 0,
                bitsPerPixel: 0
              )
        else { return -1.0 }

        // Zero-fill buffer so untouched transparent areas start with alpha 0
        if let data = rep.bitmapData {
            memset(data, 0, rep.bytesPerRow * h)
        }
        cacheDisplay(in: bounds, to: rep)

        let px = min(max(0, Int(localPoint.x.rounded(.down))), w - 1)
        // NSBitmapImageRep pixel (0,0) is top-left while unflipped NSView (0,0) is bottom-left
        let py = isFlipped
            ? min(max(0, Int(localPoint.y.rounded(.down))), h - 1)
            : min(max(0, h - 1 - Int(localPoint.y.rounded(.down))), h - 1)
        let color = rep.colorAt(x: px, y: py) ?? .clear
        return Double(color.alphaComponent)
    }
}

@MainActor
public enum NonActivatingPanelVerifier {
    public static func verify() -> NonActivatingPanelReport {
        AppKitBootstrap.ensureAccessoryApp()

        let frontmostBefore = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let panelFrame = NSRect(x: 120, y: 120, width: 320, height: 120)
        // Pill occupies x: 60..260, y: 36..84 with cornerRadius = 24
        let pillRect = NSRect(x: 60, y: 36, width: 200, height: 48)

        let panel = LassoNonActivatingPanel(contentRect: panelFrame)
        let container = PassthroughOverlayContainerView(
            frame: NSRect(origin: .zero, size: panelFrame.size),
            pillRect: pillRect
        )
        panel.contentView = container
        panel.orderFrontRegardless()
        AppKitBootstrap.pumpRunLoop(seconds: 0.04)

        let frontmostAfterShow = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let inactiveAfterShow = !NSApp.isActive

        // Test 3 critical points:
        // 1) Transparent outer margin: (16, 16) -> must be nil & alpha == 0
        let marginPoint = NSPoint(x: 16, y: 16)
        let marginHit = container.hitTest(marginPoint)
        let marginAlpha = container.renderedAlpha(at: marginPoint)

        // 2) Rounded-corner cutout INSIDE pillRect's bounding box (60..260 x 36..84), e.g. (62, 38):
        //    Distance from circle center (84, 60) is sqrt(22^2 + 22^2) = 31.11 > 24 -> outside rounded pill!
        //    Proves shape/pixel-accurate passthrough rather than coarse rectangular box hit-testing.
        let cornerCutoutPoint = NSPoint(x: 62, y: 38)
        let cornerHit = container.hitTest(cornerCutoutPoint)
        let cornerAlpha = container.renderedAlpha(at: cornerCutoutPoint)

        // 3) Pill center: (160, 60) -> must hit `pillButton` & alpha > 0.9
        let centerPoint = NSPoint(x: 160, y: 60)
        let centerHit = container.hitTest(centerPoint)
        let centerAlpha = container.renderedAlpha(at: centerPoint)

        let acceptsFirst = container.pillButton.acceptsFirstMouse(for: nil)

        // Dispatch click event through panel.sendEvent at pill center and verify button fires WITHOUT activating NSApp!
        let now = ProcessInfo.processInfo.systemUptime
        if let down = NSEvent.mouseEvent(
            with: .leftMouseDown,
            location: centerPoint,
            modifierFlags: [],
            timestamp: now,
            windowNumber: panel.windowNumber,
            context: nil,
            eventNumber: 90_001,
            clickCount: 1,
            pressure: 1.0
        ), let up = NSEvent.mouseEvent(
            with: .leftMouseUp,
            location: centerPoint,
            modifierFlags: [],
            timestamp: now + 0.01,
            windowNumber: panel.windowNumber,
            context: nil,
            eventNumber: 90_002,
            clickCount: 1,
            pressure: 0.0
        ) {
            panel.sendEvent(down)
            panel.sendEvent(up)
        }
        // Also dispatch click at transparent margin (16, 16) and corner cutout (62, 38) -> must NOT increment clickCount!
        for pt in [marginPoint, cornerCutoutPoint] {
            if let down = NSEvent.mouseEvent(
                with: .leftMouseDown,
                location: pt,
                modifierFlags: [],
                timestamp: now + 0.02,
                windowNumber: panel.windowNumber,
                context: nil,
                eventNumber: 90_003,
                clickCount: 1,
                pressure: 1.0
            ) {
                panel.sendEvent(down)
            }
        }
        AppKitBootstrap.pumpRunLoop(seconds: 0.03)

        let frontmostAfterClick = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let inactiveAfterClick = !NSApp.isActive
        let firedCount = container.pillButton.clickCount

        panel.orderOut(nil)
        panel.close()

        return NonActivatingPanelReport(
            frontmostPIDBeforeShow: frontmostBefore,
            frontmostPIDAfterShow: frontmostAfterShow,
            frontmostPIDAfterButtonClick: frontmostAfterClick,
            appRemainedInactiveThroughout: inactiveAfterShow && inactiveAfterClick
                && frontmostBefore == frontmostAfterShow
                && frontmostBefore == frontmostAfterClick,
            panelCanBecomeKey: panel.canBecomeKey,
            panelCanBecomeMain: panel.canBecomeMain,
            transparentMarginHitTestIsNil: marginHit == nil,
            roundedCornerCutoutHitTestIsNil: cornerHit == nil,
            pillCenterHitTestMatchedButton: centerHit === container.pillButton,
            transparentMarginPixelAlpha: marginAlpha,
            roundedCornerCutoutPixelAlpha: cornerAlpha,
            pillCenterPixelAlpha: centerAlpha,
            buttonAcceptsFirstMouse: acceptsFirst,
            buttonActionFiredCount: firedCount
        )
    }
}
