@preconcurrency import WebKit
import Metal
import UIKit
import simd

/// The browser: tabs (each a web view of its own, so a tab keeps its scroll and forms), the page
/// hung in the scene as a window and snapshotted from a veiled web view, gaze hover and clicks
/// through the helper script, typing from the scene keyboard or dictation, logins saved to the
/// Keychain and offered back, history and bookmarks, and immersive WebXR sessions in which the
/// web view fills the screen and the app pushes the head pose and the hands into the page every
/// frame. The Unity app's `WebBrowserSession.cs` behaviour, on WebKit directly. Logs [WebXR].
@MainActor
final class Browser: NSObject, WKScriptMessageHandler, ObservableObject {
    enum Prompt: Equatable {
        case save(Credential)
        case fill(host: String, credentials: [Credential])
        /// A page asking for a WebXR session: may it have the wearer's hands?
        case hands(host: String, ar: Bool)
    }

    static let maxTabs = 6
    static let widths: [Float] = [0.8, 1.25, 1.9, 2.8]

    let device: MTLDevice
    let pageSize = CGSize(width: 1280, height: 800)
    private(set) var tabs: [WebTab] = []
    @Published private(set) var currentIndex = 0
    @Published private(set) var isImmersive = false
    /// The session is immersive-ar: the page draws over the app's passthrough, in 6DoF.
    private(set) var isAR = false
    /// What is being typed for the address bar, with its cursor.
    @Published private(set) var addressEdit = TextEdit()
    var typed: String {
        get { addressEdit.text }
        set { addressEdit = TextEdit(newValue) }
    }
    /// The focused page field as the page last reported it, split at its cursor (a password's
    /// characters are dots by then: the helper never reports them).
    private(set) var fieldBefore = ""
    private(set) var fieldAfter = ""
    /// What the keyboard's bar shows: the page's field, or the address being typed.
    var keyboardField: (before: String, after: String) {
        fieldFocused ? (fieldBefore, fieldAfter) : (addressEdit.before, addressEdit.after)
    }
    @Published private(set) var prompt: Prompt?
    @Published private(set) var fieldFocused = false
    @Published private(set) var keyboardShown = false
    @Published private(set) var placing = false
    var window = BrowserWindow()
    private(set) var state = BrowserStore.load()
    private var config: WebBridge.Config
    private var textScalePercent: Int
    private let veil = UIView(frame: CGRect(x: 0, y: 0, width: 1280, height: 800))
    private var snapshotTimer: Timer?
    private var screenBounds = CGRect.zero
    private var lastHover: Double = 0
    private var hoverOff = false
    private var announcedHosts = Set<String>()
    private var lastHistoryCheck: Double = 0
    private var handsWereSent = false
    private var saveSoon: Task<Void, Never>?

    var current: WebTab? { tabs.indices.contains(currentIndex) ? tabs[currentIndex] : nil }
    /// A page asked for full screen on a video with an http(s) source: the app's own player shows it
    /// (with its stereo and 360 formats), since the page's picture never carries hardware video.
    var onPlayVideo: ((URL, String, String) -> Void)?
    /// A page filled its window with a video (its full screen): true to make the window as large
    /// as it goes, false to put it back.
    var onTheater: ((Bool) -> Void)?
    var isOpen: Bool { !tabs.isEmpty }

    init(device: MTLDevice, config: WebBridge.Config, textScalePercent: Int) {
        self.device = device
        self.config = config
        self.textScalePercent = textScalePercent
        super.init()
        veil.alpha = 0.01
        veil.isUserInteractionEnabled = false
        veil.backgroundColor = .black
    }

    // MARK: Opening and closing

    /// Puts the veil in the window (snapshots need a view in a window) and opens the saved tabs,
    /// or the start page.
    func open(in uiWindow: UIWindow, head: simd_float4x4, launchURL: URL? = nil) {
        screenBounds = uiWindow.bounds
        if veil.superview == nil {
            uiWindow.addSubview(veil)
            layoutVeil()
        }
        if tabs.isEmpty {
            let saved = state.tabs.filter { !$0.url.isEmpty }
            if let launchURL {
                _ = newTab(private: false, url: launchURL)
            } else if saved.isEmpty {
                _ = newTab(private: false, url: nil)
            } else {
                for record in saved.prefix(Self.maxTabs) { _ = newTab(private: false, url: URL(string: record.url)) }
                switchTab(min(state.currentTab, tabs.count - 1))
            }
        }
        window.place(ahead: head)
        snapshotTimer?.invalidate()
        snapshotTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 12.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.current?.snapshot() }
        }
        log("[WebXR] Browser open: \(tabs.count) tabs, text scale \(textScalePercent)%")
    }

    func close() {
        snapshotTimer?.invalidate()
        snapshotTimer = nil
        if isImmersive { endSession() }
        for tab in tabs { tab.webView.removeFromSuperview() }
        tabs.removeAll()
        veil.removeFromSuperview()
        persist()
        log("[WebXR] Browser closed")
    }

    private func layoutVeil() {
        veil.transform = .identity
        veil.frame = CGRect(origin: .zero, size: pageSize)
        veil.center = CGPoint(x: screenBounds.midX, y: screenBounds.midY)
    }

    // MARK: Tabs

    @discardableResult
    func newTab(private isPrivate: Bool, url: URL?) -> WebTab? {
        guard tabs.count < Self.maxTabs else { log("[WebXR] No more than \(Self.maxTabs) tabs"); return nil }
        let configuration = WebTab.configuration(private: isPrivate, userScripts: WebBridge.userScripts(config: config), handler: self,
                                                 handlerNames: [WebBridge.handlerName])
        let tab = WebTab(device: device, isPrivate: isPrivate, configuration: configuration, pageSize: pageSize)
        tab.setTextScale(percent: textScalePercent)
        tab.onChange = { [weak self] tab in self?.tabChanged(tab) }
        tabs.append(tab)
        switchTab(tabs.count - 1)
        if let url { tab.load(url) } else { loadStartPage(in: tab) }
        log("[WebXR] New \(isPrivate ? "private " : "")tab \(tabs.count)")
        return tab
    }

    func switchTab(_ index: Int) {
        guard tabs.indices.contains(index) else { return }
        for (i, tab) in tabs.enumerated() where i != index { tab.webView.removeFromSuperview() }
        currentIndex = index
        let tab = tabs[index]
        if tab.webView.superview !== veil {
            tab.setTextScale(percent: textScalePercent)
            veil.addSubview(tab.webView)
        }
        typed = ""
        persistSoon()
    }

    func closeTab() {
        guard let tab = current else { return }
        tab.webView.removeFromSuperview()
        tabs.remove(at: currentIndex)
        if tabs.isEmpty {
            close()
        } else {
            switchTab(min(currentIndex, tabs.count - 1))
        }
    }

    func cycleTab() {
        guard tabs.count > 1 else { return }
        switchTab((currentIndex + 1) % tabs.count)
    }

    private func loadStartPage(in tab: WebTab) {
        guard let page = WebBridge.startPage else { log("[WebXR] No start page in the bundle"); return }
        tab.webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
    }

    // MARK: Navigation

    func go(_ text: String) {
        let address = WebBridge.normalizeAddress(text)
        guard !address.isEmpty, let tab = current else { return }
        if address == WebBridge.startPageAddress { loadStartPage(in: tab); return }
        if let url = URL(string: address) { tab.load(url) }
        typed = ""
    }

    func back() { current?.webView.goBack() }
    func forward() { current?.webView.goForward() }
    func reload() { current?.webView.reload() }
    func home() { if let tab = current { loadStartPage(in: tab) } }

    func toggleBookmark() {
        guard let tab = current, let url = tab.url?.absoluteString, url.hasPrefix("http") else { return }
        let added = BrowserStore.toggleBookmark(BrowserRecord(url: url, title: tab.title), in: &state)
        log("[WebXR] \(added ? "Bookmarked" : "Unbookmarked") \(url)")
        persistSoon()
    }

    func isBookmarked() -> Bool {
        guard let url = current?.url?.absoluteString else { return false }
        return state.bookmarks.contains { $0.url == url }
    }

    func cycleSize() {
        let i = Self.widths.firstIndex { abs($0 - window.widthMeters) < 0.01 } ?? 1
        window.widthMeters = Self.widths[(i + 1) % Self.widths.count]
        log(String(format: "[WebXR] Window %.2f m wide", window.widthMeters))
    }

    func togglePlacing() { placing.toggle() }

    /// Scrolls the page at the gaze, or its middle, by `dy` CSS pixels (a controller's stick).
    func scroll(dy: Float) {
        run(WebBridge.scroll(0.5, 0.5, 0, dy))
    }

    /// The page's text size, applied live from the settings or the bar's buttons. Never during a
    /// WebXR session: a frame change there made a player end its session (2026-11-07).
    func setTextScale(_ percent: Int) {
        guard percent != textScalePercent, !isImmersive else { return }
        textScalePercent = percent
        for tab in tabs { tab.setTextScale(percent: percent) }
        log("[WebXR] Text scale \(percent)%")
    }
    func toggleKeyboard() { keyboardShown.toggle() }

    func clearHistory() {
        state.history.removeAll()
        persist()
        sendLists()
        log("[WebXR] History cleared")
    }

    // MARK: Typing

    /// Text from the scene keyboard, a Bluetooth keyboard or dictation: into the page's focused
    /// field, else the address bar.
    func type(_ text: String) {
        if fieldFocused { run(WebBridge.type(text)) } else { addressEdit.insert(text) }
    }

    func key(_ name: String) {
        if fieldFocused {
            run(WebBridge.key(name))
            return
        }
        switch name {
        case "Backspace", "Clear", "ArrowLeft", "ArrowRight": addressEdit.key(name)
        case "Enter": go(typed)
        default: break
        }
    }

    // MARK: Logins

    func answerPrompt(yes: Bool) {
        guard let prompt else { return }
        self.prompt = nil
        switch prompt {
        case .save(let credential):
            if yes {
                let ok = CredentialStore.save(credential)
                log("[WebXR] Password for \(credential.host) \(ok ? "saved" : "not saved")")
            }
        case .fill(_, let credentials):
            if yes, let first = credentials.first { run(WebBridge.fill(first.username, first.password)) }
        case .hands(let host, let ar):
            // "Not now": the session goes ahead, with the head pose and a plain select only.
            log("[WebXR] \(host): hand positions \(yes ? "allowed" : "not allowed") for this session")
            handsAllowed = yes
            startPreparedSession(ar: ar)
        }
    }

    /// "Always" on the hand question: this session, and from now on for this site.
    func allowHandsAlways() {
        guard case .hands(let host, let ar)? = prompt else { return }
        prompt = nil
        if current?.isPrivate != true { HandAccess.set(.always, for: host) }
        log("[WebXR] \(host): hand positions always allowed")
        handsAllowed = true
        startPreparedSession(ar: ar)
    }

    /// The site on the bar's hand setting, for the button there.
    var handAccessHere: HandAccess {
        guard let host = current?.url?.host, current?.isPrivate != true else { return .ask }
        return HandAccess.policy(for: host)
    }

    func cycleHandAccess() {
        guard let host = current?.url?.host, current?.isPrivate != true else { return }
        let next = HandAccess.policy(for: host).next
        HandAccess.set(next, for: host)
        log("[WebXR] \(host): hand positions set to \(next.rawValue)")
    }

    // MARK: Per frame

    /// What the gaze is on, for drawing the reticle: the page point, if the gaze is on the window.
    struct Gaze {
        var uv: SIMD2<Float>
        var point: SIMD3<Float>
    }

    /// Called every frame with the head and the hands. Pushes the pose during a session, hovers
    /// the page at the gaze, scrolls at the page's edges. `select` is a pinch starting or a
    /// double tap: a click on the page (windowed) or a select (immersive). `plainSelect` says it
    /// came from a controller or the watch, so a page holding the hands gets it as a select too.
    func frame(head: simd_float4x4, hands: [TrackedHandState], select: Bool, plainSelect: Bool = false, time: Double, deltaTime: Float,
               eyeAboveFloor: Float? = nil, room: RoomModel? = nil) -> Gaze? {
        guard let tab = current else { return nil }
        if isImmersive {
            // The page's world starts where the head is and faces where it faces: a page's
            // "forward" is -z, and the tracker's own zero (the motion sensor's, in 3DoF) can be
            // anywhere, which put one page's world behind the owner (2026-11-08).
            if xrOrigin == nil {
                let f = -head.columns.2.xyz
                let yaw = atan2(-f.x, -f.z)
                xrOrigin = simd_float4x4.translation(head.columns.3.xyz) * simd_float4x4(simd_quatf(angle: yaw, axis: SIMD3(0, 1, 0)))
                log(String(format: "[WebXR] Session world faces %.0f degrees", yaw * 180 / .pi))
            }
            let fromWorld = xrOrigin!.inverse
            let local = fromWorld * head
            let p = local.columns.3.xyz
            let q = simd_quatf(local.rotationOnly)
            sendRoom(head: local, fromWorld: fromWorld, eyeAboveFloor: eyeAboveFloor, room: room, time: time)
            let exit = placeExit(head: local, hands: hands.map { $0.pinchPoint }.map { (fromWorld * SIMD4($0, 1)).xyz }, time: time)
            run(WebBridge.pose(p, q) + ";" + WebBridge.exit(exit.centre, exit.orientation, size: Self.exitSize, hovered: exit.hovered))
            if select && exit.hovered {
                log("[WebXR] Session ended by the exit button at the feet")
                endSession()
                return nil
            }
            // A page has the hands only with the wearer's say-so; without it a pinch is a plain select.
            if handsAllowed {
                var values: [Float] = [Float(hands.count)]
                for hand in hands {
                    values.append(hand.isRight ? 1 : 0)
                    values.append(hand.pinched ? 1 : 0)
                    for joint in hand.joints { let j = (fromWorld * SIMD4(joint, 1)).xyz; values += [j.x, j.y, j.z] }
                }
                if !hands.isEmpty || handsWereSent { run(WebBridge.hands(values)) }
                handsWereSent = !hands.isEmpty
            }
            if select && (plainSelect || hands.isEmpty || !handsAllowed) { run(WebBridge.select) }
            return nil
        }
        if placing {
            window.place(ahead: head)
        }
        // The page that asked has gone: nothing to answer.
        if case .hands(let host, _)? = prompt, tab.url?.host != host { prompt = nil }
        let gaze = window.gaze(from: head)
        if time - lastHover >= 1.0 / 12.0 {
            lastHover = time
            if let gaze {
                run(WebBridge.hover(gaze.uv.x, gaze.uv.y))
                hoverOff = false
                // Looking within the top or bottom 12% of the page scrolls it.
                let edge: Float = 0.12
                if gaze.uv.y < edge { run(WebBridge.scroll(gaze.uv.x, gaze.uv.y, 0, -900 * (edge - gaze.uv.y) / edge / 12)) }
                if gaze.uv.y > 1 - edge { run(WebBridge.scroll(gaze.uv.x, gaze.uv.y, 0, 900 * (gaze.uv.y - (1 - edge)) / edge / 12)) }
            } else if !hoverOff {
                hoverOff = true
                run(WebBridge.hover(-1, -1))
            }
        }
        if select, let gaze {
            run(WebBridge.click(gaze.uv.x, gaze.uv.y))
            log(String(format: "[WebXR] Click at (%.3f, %.3f)", gaze.uv.x, gaze.uv.y))
        }
        if time - lastHistoryCheck > 0.5 {
            lastHistoryCheck = time
            noteVisit(tab)
        }
        return gaze.map { Gaze(uv: $0.uv, point: $0.point) }
    }

    // MARK: The real room, for a session

    /// How far the eyes are above the real floor, while it is known in the session (the last
    /// value stands through the switch to 3DoF, where the floor is no longer tracked).
    private var sessionEyeHeight: Float?
    private var lastPlanesSent: Double = 0

    /// The floor's height for local-floor and, in AR, the room's planes for hit tests.
    private func sendRoom(head: simd_float4x4, fromWorld: simd_float4x4, eyeAboveFloor: Float?, room: RoomModel?, time: Double) {
        if let eyeAboveFloor, eyeAboveFloor > 0.4, eyeAboveFloor < 2.4, abs(eyeAboveFloor - (sessionEyeHeight ?? -1)) > 0.02 {
            if sessionEyeHeight == nil { log(String(format: "[WebXR] Eyes %.2f m above the floor", eyeAboveFloor)) }
            sessionEyeHeight = eyeAboveFloor
            run(WebBridge.floor(eyeAbove: eyeAboveFloor))
        }
        guard isAR, time - lastPlanesSent > 0.5 else { return }
        lastPlanesSent = time
        var values: [Float] = []
        for surface in (room?.all ?? []).prefix(40) {
            let plane = fromWorld * surface.transform
            let locals = surface.vertices.map(\.local)
            guard let minX = locals.map(\.x).min(), let maxX = locals.map(\.x).max(),
                  let minZ = locals.map(\.y).min(), let maxZ = locals.map(\.y).max() else { continue }
            let c = plane.columns.3.xyz
            let q = simd_quatf(plane.rotationOnly)
            values += [c.x, c.y, c.z, q.vector.x, q.vector.y, q.vector.z, q.vector.w, minX, maxX, minZ, maxZ]
        }
        // The floor runs on past the planes found so far, so a reticle always has somewhere to land.
        let floorY = head.columns.3.y - (sessionEyeHeight ?? 1.5)
        values += [0, floorY, 0, 0, 0, 0, 1, -50, 50, -50, 50]
        run(WebBridge.planes(values))
    }

    // MARK: The exit button

    /// The exit button lies at the feet, a little ahead, tilted to face the eyes, and follows
    /// the user lazily: only once they have walked or turned well away from it, so looking down
    /// at it doesn't move it (owner, 2026-11-08: the pinch and hold to leave was unreliable; a
    /// button to pinch was wanted, always there). Looking at it and pinching or tapping, or
    /// pinching with the fingers on it, ends the session.
    static let exitSize = SIMD2<Float>(0.36, 0.12)
    private static let defaultExitDrop: Float = 1.2  // below the eyes, metres, with no floor known
    private static let exitAhead: Float = 0.55
    private var exitAnchor: (position: SIMD3<Float>, forward: SIMD3<Float>)?
    private var exitTarget: (position: SIMD3<Float>, forward: SIMD3<Float>)?
    private var exitLastTime: Double = 0
    private var exitLogged = false
    private var exitWasHovered = false

    private func placeExit(head: simd_float4x4, hands: [SIMD3<Float>], time: Double) -> (centre: SIMD3<Float>, orientation: simd_quatf, hovered: Bool) {
        let eye = head.columns.3.xyz
        // Where the body faces: the gaze's level part, plus the head's up vector's, which points
        // ahead when the head is bowed to look down (the gaze's alone spins then).
        var forward = -head.columns.2.xyz + head.columns.1.xyz
        forward.y = 0
        forward = simd_length(forward) > 1e-3 ? simd_normalize(forward) : (exitAnchor?.forward ?? SIMD3(0, 0, -1))
        // A hand's breadth or two above the real floor where it is known, sitting or standing,
        // and never too far down to look at.
        let drop = sessionEyeHeight.map { min(max($0 - 0.25, 0.6), 1.5) } ?? Self.defaultExitDrop
        let ground = SIMD3(eye.x, eye.y - drop, eye.z)
        if exitTarget == nil || !isImmersive || exitAnchor == nil {
            exitTarget = (ground, forward)
            exitAnchor = exitTarget
        } else if let target = exitTarget {
            let moved = simd_distance(SIMD2(ground.x, ground.z), SIMD2(target.position.x, target.position.z)) > 0.35
            let turned = simd_dot(forward, target.forward) < cos(Float.pi / 4)
            if moved || turned || abs(ground.y - target.position.y) > 0.3 { exitTarget = (ground, forward) }
        }
        // Glides to where it is wanted.
        let dt = Float(min(max(time - exitLastTime, 0), 0.1))
        exitLastTime = time
        if var anchor = exitAnchor, let target = exitTarget {
            let k = 1 - exp(-4 * dt)
            anchor.position += (target.position - anchor.position) * k
            let f = anchor.forward + (target.forward - anchor.forward) * k
            anchor.forward = simd_length(f) > 1e-3 ? simd_normalize(f) : target.forward
            exitAnchor = anchor
        }
        let anchor = exitAnchor!
        let centre = anchor.position + anchor.forward * Self.exitAhead
        // Faces the eyes, its top edge away from the user so the label reads upright.
        let normal = simd_normalize(eye - centre)
        let up = simd_normalize(anchor.forward - normal * simd_dot(anchor.forward, normal))
        let right = simd_cross(up, normal)
        let orientation = simd_quatf(simd_float3x3(columns: (right, up, normal)))

        // Hovered: the gaze on it, or a hand's pinch point on it.
        var hovered = false
        let direction = -head.columns.2.xyz
        let facing = simd_dot(direction, normal)
        if facing < -1e-3 {
            let t = simd_dot(centre - eye, normal) / facing
            if t > 0 {
                let hit = eye + direction * t - centre
                hovered = abs(simd_dot(hit, right)) < Self.exitSize.x / 2 + 0.03 && abs(simd_dot(hit, up)) < Self.exitSize.y / 2 + 0.03
            }
        }
        if !hovered { hovered = hands.contains { simd_distance($0, centre) < 0.12 } }
        if !exitLogged {
            exitLogged = true
            log(String(format: "[WebXR] Exit button at (%.2f, %.2f, %.2f), eyes at (%.2f, %.2f, %.2f)", centre.x, centre.y, centre.z, eye.x, eye.y, eye.z))
        }
        if hovered != exitWasHovered { exitWasHovered = hovered; log("[WebXR] Exit button \(hovered ? "looked at" : "left")") }
        return (centre, orientation, hovered)
    }

    // MARK: Sessions

    /// The session's world in the tracker's: set from the head on the session's first frame, and
    /// again after a tracking switch (the 3DoF switch comes a moment into a session).
    private var xrOrigin: simd_float4x4?
    func recentreSession() { if isImmersive { xrOrigin = nil } }

    /// The page's text zoom laid it out small and broke WebXR (owner, 2026-11-08): before a
    /// session starts the page is laid out at 1:1, and gets the owner's zoom back when it ends.
    /// The page waits for this (a resize during a session made a player end it, 2026-11-07).
    private var zoomHeldForSession = false
    private var handsAllowed = false

    /// A page asked for a session. It waits (a held request has no time limit) while the wearer
    /// says whether it may have their hands, unless the site already has an answer.
    private func sessionRequested(ar: Bool) {
        run(WebBridge.sessionHold)
        let host = current?.url?.host ?? String(localized: "This page")
        switch current?.isPrivate == true ? HandAccess.ask : HandAccess.policy(for: host) {
        case .always: handsAllowed = true; startPreparedSession(ar: ar)
        case .never: handsAllowed = false; startPreparedSession(ar: ar)
        case .ask:
            handsAllowed = false
            prompt = .hands(host: host, ar: ar)
            log("[WebXR] Asking whether \(host) may have the hand positions")
        }
    }

    private func startPreparedSession(ar: Bool) {
        if ar {
            current?.setTransparent(true)
            veil.backgroundColor = .clear
        }
        let zoomed = textScalePercent != 100
        if zoomed {
            current?.setTextScale(percent: 100)
            zoomHeldForSession = true
            log("[WebXR] Text scale 100% for the session (was \(textScalePercent)%)")
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + (zoomed ? 0.3 : 0)) { [weak self] in self?.run(WebBridge.sessionReady) }
        // A page that asked and never started gets its zoom back.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self, !self.isImmersive else { return }
            if ar { self.current?.setTransparent(false); self.veil.backgroundColor = .black }
            guard self.zoomHeldForSession else { return }
            self.zoomHeldForSession = false
            for tab in self.tabs { tab.setTextScale(percent: self.textScalePercent) }
            log("[WebXR] No session after the request: text scale \(self.textScalePercent)% back")
        }
    }

    private func beginSession(ar: Bool) {
        guard !isImmersive else { return }
        isAR = ar
        sessionEyeHeight = nil
        lastPlanesSent = 0
        isImmersive = true
        xrOrigin = nil
        exitAnchor = nil
        exitTarget = nil
        exitLogged = false
        exitWasHovered = false
        // The page zoom that makes text readable in the window would show the session's canvas
        // at 1.5x, one eye across the screen and the other off its edge: the page draws at 1:1
        // for the session and gets its zoom back after.
        // The view keeps its layout size: changing it here fired a resize the owner's player
        // answered by disposing its renderer, ending the session 0.2 s in (2026-11-07). The veil
        // is scaled from whatever size the view has to the screen; the shim sizes the session's
        // framebuffer itself.
        if let bounds = veil.window?.bounds { screenBounds = bounds }
        let layout = current?.webView.frame.size ?? pageSize
        veil.alpha = 1
        veil.transform = CGAffineTransform(scaleX: screenBounds.width / max(layout.width, 1), y: screenBounds.height / max(layout.height, 1))
        veil.center = CGPoint(x: screenBounds.midX, y: screenBounds.midY)
        veil.superview?.bringSubviewToFront(veil)
        handsWereSent = false
        log("[WebXR] Immersive session started: " + (ar ? "AR, the page over the passthrough" : "the page has the screen"))
    }

    func endSession() {
        guard isImmersive else { return }
        run(WebBridge.endSession)
        sessionEnded(why: "the app ended it")
    }

    private func sessionEnded(why: String) {
        guard isImmersive else { return }
        isImmersive = false
        if isAR {
            isAR = false
            for tab in tabs { tab.setTransparent(false) }
            veil.backgroundColor = .black
        }
        if zoomHeldForSession {
            zoomHeldForSession = false
            for tab in tabs { tab.setTextScale(percent: textScalePercent) }
            log("[WebXR] Text scale \(textScalePercent)% back")
        }
        veil.alpha = 0.01
        layoutVeil()
        log("[WebXR] Session ended (\(why))")
    }

    // MARK: Messages from the page

    nonisolated func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        // WKScriptMessage is delivered on the main thread; read its body there.
        MainActor.assumeIsolated {
            guard let body = message.body as? [String: Any], let event = body["event"] as? String else { return }
            self.handle(event, body)
        }
    }

    private func handle(_ event: String, _ body: [String: Any]) {
        switch event {
        case "sessionrequest": sessionRequested(ar: body["mode"] as? String == "immersive-ar")
        case "sessionstart": beginSession(ar: body["mode"] as? String == "immersive-ar")
        case "sessionend":
            if let fps = (body["fps"] as? NSNumber)?.floatValue, fps > 0 {
                UserDefaults.standard.set(fps, forKey: "webxr.lastFps")
                log(String(format: "[WebXR] The session averaged %.1f frames a second", fps))
            }
            sessionEnded(why: (body["why"] as? String).map { String($0.prefix(120)) } ?? "the page ended it")
        case "startpage": sendLists()
        case "videofill":
            onTheater?(body["on"] as? Bool ?? false)
        case "videofullscreen":
            guard let text = body["src"] as? String, let url = URL(string: text),
                  let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return }
            let title = (body["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? url.lastPathComponent
            playNatively(url, title: title, hint: body["hint"] as? String ?? "")
        case "console":
            let level = body["level"] as? String ?? "log"
            let text = body["text"] as? String ?? ""
            log("[WebXR] page \(level): \(text.prefix(300))")
        case "credentials":
            guard let host = body["host"] as? String, let pass = body["pass"] as? String, !pass.isEmpty else { return }
            let user = body["user"] as? String ?? ""
            let credential = Credential(host: host, username: user, password: pass)
            if !CredentialStore.credentials(for: host).contains(credential) {
                prompt = .save(credential)
                log("[WebXR] Offering to save the password for \(host)")
            }
        case "login":
            guard let host = body["host"] as? String, !announcedHosts.contains(host) else { return }
            announcedHosts.insert(host)
            let saved = CredentialStore.credentials(for: host)
            if !saved.isEmpty {
                prompt = .fill(host: host, credentials: saved)
                log("[WebXR] Offering the saved login for \(host)")
            }
        case "focus":
            let has = (body["has"] as? Int ?? 0) != 0
            fieldFocused = has
            if has { keyboardShown = true } else { fieldBefore = ""; fieldAfter = "" }
        case "field":
            // Never logged: this is what the wearer is typing.
            let text = body["text"] as? String ?? ""
            let units = Array(text.utf16)
            let caret = min(max(body["caret"] as? Int ?? units.count, 0), units.count)
            fieldBefore = String(decoding: units[0..<caret], as: UTF16.self)
            fieldAfter = String(decoding: units[caret...], as: UTF16.self)
        case "click":
            log("[WebXR] page click: \(body["hit"] ?? "") \(body["note"] ?? "")")
        case "typed", "key":
            if let note = body["note"] as? String { log("[WebXR] page \(event): \(note)") }
        case "close":
            close()
        default:
            break
        }
    }

    // MARK: Store

    /// Hands a page's video to the app's player. A normal tab's cookies go along through the shared
    /// cookie storage, which AVURLAsset reads, for streams that need the page's session; a private
    /// tab's stay in the tab.
    private func playNatively(_ url: URL, title: String, hint: String) {
        log("[WebXR] Video to the player: \(url.host() ?? "?")")
        guard let tab = current, !tab.isPrivate else { onPlayVideo?(url, title, hint); return }
        let store = tab.webView.configuration.websiteDataStore.httpCookieStore
        Task { @MainActor [weak self] in
            let cookies = await store.allCookies()
            for cookie in cookies { HTTPCookieStorage.shared.setCookie(cookie) }
            self?.onPlayVideo?(url, title, hint)
        }
    }

    private func tabChanged(_ tab: WebTab) {
        if let url = tab.url?.absoluteString, url.hasPrefix("afterglow://") {
            if url == "afterglow://clear-history" { clearHistory() }
        }
        persistSoon()
    }

    private func noteVisit(_ tab: WebTab) {
        guard !tab.isPrivate, let url = tab.url?.absoluteString, url.hasPrefix("http") else { return }
        if let last = state.history.first, last.url == url, Date().timeIntervalSince(last.date) < 60 { return }
        BrowserStore.visited(BrowserRecord(url: url, title: tab.title), in: &state)
        persistSoon()
    }

    private func sendLists() {
        func items(_ records: [BrowserRecord]) -> [[String: Any]] {
            records.prefix(12).map { r in
                ["url": r.url, "label": r.title.isEmpty ? (URL(string: r.url)?.host ?? r.url) : r.title,
                 "host": URL(string: r.url)?.host ?? "", "when": ISO8601DateFormatter().string(from: r.date)]
            }
        }
        var lists: [String: Any] = ["bookmarks": items(state.bookmarks), "history": items(state.history)]
        let fps = UserDefaults.standard.float(forKey: "webxr.lastFps")
        if fps > 0 { lists["webxrFps"] = Int(fps.rounded()) }
        if let data = try? JSONSerialization.data(withJSONObject: lists), let json = String(data: data, encoding: .utf8) {
            run(WebBridge.lists(json))
        }
    }

    private func persistSoon() {
        saveSoon?.cancel()
        saveSoon = Task { @MainActor in
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { persist() }
        }
    }

    private func persist() {
        state.tabs = tabs.filter { !$0.isPrivate }.map { BrowserRecord(url: $0.url?.absoluteString ?? WebBridge.startPageAddress, title: $0.title) }
            .map { $0.url.hasPrefix("file://") ? BrowserRecord(url: WebBridge.startPageAddress, title: "Start") : $0 }
        state.currentTab = currentIndex
        BrowserStore.save(state)
    }

    private func run(_ script: String) {
        current?.webView.evaluateJavaScript(script) { _, error in
            if let error, (error as NSError).code != WKError.javaScriptExceptionOccurred.rawValue {
                // Pages without the shim (file errors, blank) raise; nothing to do.
            }
        }
    }
}
