// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import AppKit

// A small always-on-top instruction panel that guides the user through installing
// the TabMail add-on in Thunderbird via "Install Add-on From File" (the reliable
// method; drag-and-drop onto Thunderbird proved unreliable). The XPI is placed in
// ~/Downloads by the launcher before this panel is shown. We never modify the
// Thunderbird.app bundle.
// Usage: AddTabMailHelper [icon-path]

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let iconImage: NSImage?
    private var panel: NSPanel?

    init(iconImage: NSImage?) {
        self.iconImage = iconImage
        super.init()
    }

    private func makeLabel(_ text: String, size: CGFloat, bold: Bool, frame: NSRect) -> NSTextField {
        let label = NSTextField(frame: frame)
        label.stringValue = text
        label.isEditable = false
        label.isBordered = false
        label.drawsBackground = false
        label.isSelectable = false
        label.font = bold ? NSFont.boldSystemFont(ofSize: size) : NSFont.systemFont(ofSize: size)
        label.lineBreakMode = .byWordWrapping
        label.maximumNumberOfLines = 0
        return label
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let width: CGFloat = 520
        let height: CGFloat = 360

        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                            styleMask: [.titled, .closable, .nonactivatingPanel, .utilityWindow],
                            backing: .buffered, defer: false)
        panel.title = "Add TabMail to Thunderbird"
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.center()

        let content = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))

        let icon = NSImageView(frame: NSRect(x: 28, y: 300, width: 56, height: 56))
        icon.image = iconImage
        icon.imageScaling = .scaleProportionallyUpOrDown
        content.addSubview(icon)

        let title = makeLabel("Finish installing TabMail", size: 17, bold: true,
                              frame: NSRect(x: 96, y: 314, width: width - 116, height: 28))
        content.addSubview(title)

        let steps = makeLabel("The TabMail add-on (TabMail.xpi) has been saved to your Downloads folder and revealed in Finder.\n\nTo install it in Thunderbird:\n\n1.  Open  \u{2630} Menu  \u{25B8}  Add-ons and Themes\n2.  Click the  \u{2699} button  \u{25B8}  \u{201C}Install Add-on From File\u{2026}\u{201D}\n3.  Select  TabMail.xpi  from Downloads, then click Add",
                              size: 13, bold: false,
                              frame: NSRect(x: 28, y: 56, width: width - 56, height: 240))
        content.addSubview(steps)

        let done = NSButton(frame: NSRect(x: width - 110, y: 18, width: 90, height: 30))
        done.title = "Done"
        done.bezelStyle = .rounded
        done.target = self
        done.action = #selector(doneClicked)
        done.keyEquivalent = "\r"
        content.addSubview(done)

        panel.contentView = content
        panel.orderFrontRegardless()
        self.panel = panel
    }

    @objc private func doneClicked() {
        NSApp.terminate(nil)
    }
}

let args = CommandLine.arguments
var iconImage: NSImage?
if args.count >= 2 {
    iconImage = NSImage(contentsOfFile: args[1])
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate(iconImage: iconImage)
app.delegate = delegate
app.run()
