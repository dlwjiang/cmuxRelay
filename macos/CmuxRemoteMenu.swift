import AppKit
import CoreImage
import Darwin
import Foundation

struct BridgeStatus {
    let running: Bool
    let pid: Int?
    let port: Int
    let tailscaleConnected: Bool
    let tailscaleUrl: String?
    let userspaceMode: Bool
    let autostart: Bool
    let hasCmuxPassword: Bool
    let cmuxReachable: Bool
    let cmuxErrorCode: String
    let cmuxHint: String
    let authCode: String
    let caffeinateActive: Bool
    let configFile: String
    let logFile: String
    let bridgeToken: String
    let bridgeVersion: String?
    let repoVersion: String?
}

struct PairResponse: Decodable {
    let ok: Bool
    let pairUrl: String?
    let baseUrl: String?
    let isTailscale: Bool?
    let ttlSeconds: Int?
    let error: String?
}

private struct BridgeEnvConfig {
    let port: Int
    let bridgeToken: String
    let hasCmuxPassword: Bool
    let userspaceMode: Bool
}

private struct TailscaleSnapshot {
    let connected: Bool
    let url: String?
}

private struct HealthApiResponse: Decodable {
    struct InnerHealth: Decodable {
        let cmuxReachable: Bool?
        let errorCode: String?
        let hint: String?
        let error: String?
        let bridgeVersion: String?
    }
    struct InnerCaffeinate: Decodable {
        let active: Bool?
    }
    let bridgeVersion: String?
    let authenticated: Bool?
    let authCode: String?
    let health: InnerHealth?
    let caffeinate: InnerCaffeinate?
}

private struct PairCreateApiResponse: Decodable {
    let ok: Bool?
    let code: String?
    let ttlSeconds: Int?
    let error: String?
}

private func isBridgeProcess(pid: Int32) -> Bool {
    guard kill(pid, 0) == 0 else { return false }
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size: Int = 0
    if sysctl(&mib, UInt32(mib.count), nil, &size, nil, 0) != 0 || size <= 0 {
        return false
    }
    var buf = [UInt8](repeating: 0, count: size)
    if sysctl(&mib, UInt32(mib.count), &buf, &size, nil, 0) != 0 {
        return false
    }
    // Replace NUL separators with spaces to inspect exec path + argv safely
    let printable = buf.prefix(size).map { $0 == 0 ? UInt8(32) : $0 }
    let cmdline = String(decoding: printable, as: UTF8.self)
    return cmdline.contains("src/index.ts")
}

private final class LockedPipeBuffer {
    private let lock = NSLock()
    private var data = Data()
    private var closed = false
    private let maxBytes: Int

    init(maxBytes: Int) {
        self.maxBytes = maxBytes
    }

    func append(_ chunk: Data) {
        lock.lock()
        defer { lock.unlock() }
        if data.count < maxBytes {
            let remaining = maxBytes - data.count
            if chunk.count <= remaining {
                data.append(chunk)
            } else {
                data.append(chunk.prefix(remaining))
            }
        }
    }

    func markClosedOnce() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if closed { return false }
        closed = true
        return true
    }

    func snapshotString() -> String {
        lock.lock()
        let copy = data
        lock.unlock()
        return String(data: copy, encoding: .utf8) ?? ""
    }
}

final class ShellRunner {
    let repoPath: String
    let scriptPath: String

    init() {
        if let configuredRepoPath = Bundle.main.object(forInfoDictionaryKey: "CmuxRepoPath") as? String,
           !configuredRepoPath.isEmpty {
            self.repoPath = configuredRepoPath
        } else {
            let exeDir = (CommandLine.arguments[0] as NSString).deletingLastPathComponent
            self.repoPath = ((exeDir as NSString).appendingPathComponent("../../..") as NSString).standardizingPath
        }
        self.scriptPath = (self.repoPath as NSString).appendingPathComponent("scripts/cmux-remote.sh")
    }

    func runProcessSync(
        executable: String,
        args: [String],
        extraEnv: [String: String]? = nil,
        timeoutSeconds: Double = 15.0,
        maxBytes: Int = 256 * 1024
    ) -> (Int32, String, String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = args

        if let extraEnv, !extraEnv.isEmpty {
            var env = ProcessInfo.processInfo.environment
            for (k, v) in extraEnv {
                env[k] = v
            }
            proc.environment = env
        }

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        do {
            try proc.run()
        } catch {
            return (1, "", error.localizedDescription)
        }

        // Drain stdout and stderr asynchronously via readabilityHandler with lock-guarded buffers
        let group = DispatchGroup()
        let outBuf = LockedPipeBuffer(maxBytes: maxBytes)
        let errBuf = LockedPipeBuffer(maxBytes: maxBytes)
        let outHandle = outPipe.fileHandleForReading
        let errHandle = errPipe.fileHandleForReading

        group.enter()
        outHandle.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                if outBuf.markClosedOnce() { group.leave() }
            } else {
                outBuf.append(chunk)
            }
        }

        group.enter()
        errHandle.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty {
                handle.readabilityHandler = nil
                if errBuf.markClosedOnce() { group.leave() }
            } else {
                errBuf.append(chunk)
            }
        }

        let waitSem = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            proc.waitUntilExit()
            waitSem.signal()
        }

        var timedOut = false
        if waitSem.wait(timeout: .now() + timeoutSeconds) == .timedOut {
            timedOut = true
            proc.terminate()
            if waitSem.wait(timeout: .now() + 1.0) == .timedOut {
                kill(proc.processIdentifier, SIGKILL)
                _ = waitSem.wait(timeout: .now() + 1.0)
            }
        }

        _ = group.wait(timeout: .now() + 1.0)
        outHandle.readabilityHandler = nil
        errHandle.readabilityHandler = nil
        if outBuf.markClosedOnce() { group.leave() }
        if errBuf.markClosedOnce() { group.leave() }
        try? outHandle.close()
        try? errHandle.close()

        let outStr = outBuf.snapshotString()
        let errStr = errBuf.snapshotString()
        if timedOut {
            return (124, outStr, errStr.isEmpty ? "Command timed out" : errStr)
        }
        return (proc.terminationStatus, outStr, errStr)
    }

    func run(
        _ args: [String],
        extraEnv: [String: String]? = nil,
        timeoutSeconds: Double = 30.0,
        completion: @escaping (Int32, String, String) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async {
            let (code, outStr, errStr) = self.runProcessSync(
                executable: "/bin/bash",
                args: [self.scriptPath] + args,
                extraEnv: extraEnv,
                timeoutSeconds: timeoutSeconds
            )
            DispatchQueue.main.async {
                completion(code, outStr, errStr)
            }
        }
    }
}

final class NativeStatusProbe {
    private let homeDir: String
    private let configFile: String
    private let pidFile: String
    private let logFile: String
    private let tsSockFile: String
    private let plistPath: String
    private let runner: ShellRunner
    private let urlSession: URLSession

    private let tsQueue = DispatchQueue(label: "com.cmux.relay.tailscale")
    private var cachedTailscaleBin: String?
    private var tailscaleBinChecked = false
    private var cachedTailscale = TailscaleSnapshot(connected: false, url: nil)
    private var cachedTailscaleUserspace: Bool?
    private var lastTailscaleCheckAt: Date?

    init(runner: ShellRunner) {
        self.runner = runner
        self.homeDir = NSHomeDirectory()
        self.configFile = "\(homeDir)/.config/cmux-remote/bridge.env"
        self.pidFile = "\(homeDir)/.local/state/cmux-remote/bridge.pid"
        self.logFile = "\(homeDir)/.local/state/cmux-remote/bridge.log"
        self.tsSockFile = "\(homeDir)/.local/state/cmux-remote/tailscaled.sock"
        self.plistPath = "\(homeDir)/Library/LaunchAgents/com.cmux.remote-bridge.plist"

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 2.5
        cfg.timeoutIntervalForResource = 3.0
        cfg.waitsForConnectivity = false
        self.urlSession = URLSession(configuration: cfg)
    }

    private func unquoteEnvValue(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count >= 2 && trimmed.hasPrefix("'") && trimmed.hasSuffix("'") {
            let inner = String(trimmed.dropFirst().dropLast())
            return inner.replacingOccurrences(of: "'\\''", with: "'")
        }
        if trimmed.count >= 2 && trimmed.hasPrefix("\"") && trimmed.hasSuffix("\"") {
            return String(trimmed.dropFirst().dropLast())
        }
        return trimmed
    }

    private func readBridgeConfig() -> BridgeEnvConfig {
        guard let content = try? String(contentsOfFile: configFile, encoding: .utf8) else {
            return BridgeEnvConfig(port: 4380, bridgeToken: "", hasCmuxPassword: false, userspaceMode: false)
        }
        var map: [String: String] = [:]
        for line in content.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("#") { continue }
            guard let eq = trimmed.firstIndex(of: "=") else { continue }
            let key = String(trimmed[..<eq]).trimmingCharacters(in: .whitespaces)
            let val = unquoteEnvValue(String(trimmed[trimmed.index(after: eq)...]))
            map[key] = val
        }
        let port = Int(map["PORT"] ?? "") ?? 4380
        let token = map["BRIDGE_TOKEN"] ?? ""
        let hasPw = !(map["CMUX_SOCKET_PASSWORD"] ?? "").isEmpty
        let userspace = map["USE_USERSPACE_TAILSCALE"] == "1"
        return BridgeEnvConfig(port: port, bridgeToken: token, hasCmuxPassword: hasPw, userspaceMode: userspace)
    }

    private func readRunningPid() -> Int? {
        guard let raw = try? String(contentsOfFile: pidFile, encoding: .utf8) else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let pid = Int32(trimmed), pid > 0 else { return nil }
        return isBridgeProcess(pid: pid) ? Int(pid) : nil
    }

    private func readRepoVersion() -> String? {
        let versionPath = (runner.repoPath as NSString).appendingPathComponent("src/version.ts")
        guard let content = try? String(contentsOfFile: versionPath, encoding: .utf8) else {
            return nil
        }
        guard let regex = try? NSRegularExpression(pattern: #"BRIDGE_VERSION\s*=\s*['"]([^'"]+)['"]"#),
              let match = regex.firstMatch(in: content, range: NSRange(content.startIndex..., in: content)),
              let range = Range(match.range(at: 1), in: content) else {
            return nil
        }
        let version = String(content[range]).trimmingCharacters(in: .whitespacesAndNewlines)
        return version.isEmpty ? nil : version
    }

    private func findTailscaleBinaryOnQueue() -> String? {
        if tailscaleBinChecked {
            return cachedTailscaleBin
        }
        tailscaleBinChecked = true
        let candidates = [
            "/opt/homebrew/bin/tailscale",
            "/usr/local/bin/tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        ]
        for path in candidates {
            if FileManager.default.isExecutableFile(atPath: path) {
                cachedTailscaleBin = path
                return path
            }
        }
        return nil
    }

    private func probeTailscaleIfNeeded(
        userspaceMode: Bool,
        force: Bool,
        forceIfMissingUrl: Bool = false
    ) -> TailscaleSnapshot {
        return tsQueue.sync {
            let now = Date()
            let modeMatches = cachedTailscaleUserspace == userspaceMode
            let hasUrl = cachedTailscale.url != nil
            if !force &&
                modeMatches &&
                (!forceIfMissingUrl || hasUrl),
                let last = lastTailscaleCheckAt,
                now.timeIntervalSince(last) < 60.0 {
                return cachedTailscale
            }
            cachedTailscaleUserspace = userspaceMode
            lastTailscaleCheckAt = now
            guard let bin = findTailscaleBinaryOnQueue() else {
                cachedTailscale = TailscaleSnapshot(connected: false, url: nil)
                return cachedTailscale
            }
            var args: [String] = []
            if userspaceMode {
                args.append("--socket=\(tsSockFile)")
            }
            args.append(contentsOf: ["status", "--json"])
            let (code, out, _) = runner.runProcessSync(executable: bin, args: args, timeoutSeconds: 4.0)
            guard code == 0,
                  let data = out.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                cachedTailscale = TailscaleSnapshot(connected: false, url: nil)
                return cachedTailscale
            }
            let connected = (obj["BackendState"] as? String) == "Running"
            var url: String? = nil
            if connected,
               let selfObj = obj["Self"] as? [String: Any],
               var dns = selfObj["DNSName"] as? String {
                while dns.hasSuffix(".") { dns.removeLast() }
                if !dns.isEmpty {
                    url = "https://\(dns)"
                }
            }
            cachedTailscale = TailscaleSnapshot(connected: connected, url: url)
            return cachedTailscale
        }
    }

    private func fetchHealthSync(port: Int, token: String) -> HealthApiResponse? {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health") else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let sem = DispatchSemaphore(value: 0)
        let lock = NSLock()
        var parsed: HealthApiResponse? = nil
        let task = urlSession.dataTask(with: req) { data, response, _ in
            defer { sem.signal() }
            guard let http = response as? HTTPURLResponse, let data else { return }
            if (200...299).contains(http.statusCode),
               let decoded = try? JSONDecoder().decode(HealthApiResponse.self, from: data) {
                lock.lock()
                parsed = decoded
                lock.unlock()
            } else if http.statusCode == 403 {
                lock.lock()
                parsed = HealthApiResponse(
                    bridgeVersion: nil,
                    authenticated: false,
                    authCode: "forbidden_user",
                    health: nil,
                    caffeinate: nil
                )
                lock.unlock()
            }
        }
        task.resume()
        if sem.wait(timeout: .now() + 3.0) == .timedOut {
            task.cancel()
        }
        lock.lock()
        let result = parsed
        lock.unlock()
        return result
    }

    func fetchStatus(forceTailscale: Bool, completion: @escaping (BridgeStatus) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            let cfg = self.readBridgeConfig()
            let pid = self.readRunningPid()
            let running = pid != nil
            let autostart = FileManager.default.fileExists(atPath: self.plistPath)
            let ts = self.probeTailscaleIfNeeded(userspaceMode: cfg.userspaceMode, force: forceTailscale)
            let repoVersion = self.readRepoVersion()

            var cmuxReachable = false
            var cmuxErrorCode = ""
            var cmuxHint = ""
            var authCode = ""
            var caffeinateActive = false
            var bridgeVersion: String? = nil
            if running, let health = self.fetchHealthSync(port: cfg.port, token: cfg.bridgeToken) {
                cmuxReachable = health.health?.cmuxReachable ?? false
                cmuxErrorCode = health.health?.errorCode ?? ""
                cmuxHint = health.health?.hint ?? health.health?.error ?? ""
                authCode = health.authCode ?? ""
                caffeinateActive = health.caffeinate?.active ?? false
                bridgeVersion = health.bridgeVersion ?? health.health?.bridgeVersion
            }

            let status = BridgeStatus(
                running: running,
                pid: pid,
                port: cfg.port,
                tailscaleConnected: ts.connected,
                tailscaleUrl: ts.url,
                userspaceMode: cfg.userspaceMode,
                autostart: autostart,
                hasCmuxPassword: cfg.hasCmuxPassword,
                cmuxReachable: cmuxReachable,
                cmuxErrorCode: cmuxErrorCode,
                cmuxHint: cmuxHint,
                authCode: authCode,
                caffeinateActive: caffeinateActive,
                configFile: self.configFile,
                logFile: self.logFile,
                bridgeToken: cfg.bridgeToken,
                bridgeVersion: bridgeVersion,
                repoVersion: repoVersion
            )
            DispatchQueue.main.async {
                completion(status)
            }
        }
    }

    func toggleCaffeinate(port: Int, token: String, enabled: Bool, completion: @escaping (Bool, String?) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/caffeinate") else {
            completion(false, "Invalid bridge URL")
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        req.httpBody = Data("{\"enabled\":\(enabled ? "true" : "false")}".utf8)
        urlSession.dataTask(with: req) { data, response, err in
            DispatchQueue.main.async {
                if let err {
                    completion(false, err.localizedDescription)
                    return
                }
                guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                    let msg = data.flatMap { String(data: $0, encoding: .utf8) } ?? "Request failed"
                    completion(false, msg)
                    return
                }
                completion(true, nil)
            }
        }.resume()
    }

    func createPairingUrl(port: Int, token: String, userspaceMode: Bool, completion: @escaping (PairResponse) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            guard let url = URL(string: "http://127.0.0.1:\(port)/api/auth/pair/create") else {
                DispatchQueue.main.async {
                    completion(PairResponse(ok: false, pairUrl: nil, baseUrl: nil, isTailscale: false, ttlSeconds: nil, error: "Invalid bridge URL"))
                }
                return
            }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }

            let sem = DispatchSemaphore(value: 0)
            let lock = NSLock()
            var apiResp: PairCreateApiResponse? = nil
            var netErr: String? = nil
            let task = self.urlSession.dataTask(with: req) { data, response, err in
                defer { sem.signal() }
                if let err {
                    lock.lock()
                    netErr = err.localizedDescription
                    lock.unlock()
                    return
                }
                guard let http = response as? HTTPURLResponse,
                      (200...299).contains(http.statusCode),
                      let data else {
                    lock.lock()
                    netErr = "Failed to mint pairing code from local bridge."
                    lock.unlock()
                    return
                }
                let decoded = try? JSONDecoder().decode(PairCreateApiResponse.self, from: data)
                lock.lock()
                apiResp = decoded
                lock.unlock()
            }
            task.resume()
            if sem.wait(timeout: .now() + 3.0) == .timedOut {
                task.cancel()
                lock.lock()
                if netErr == nil && apiResp == nil {
                    netErr = "Timed out contacting local bridge."
                }
                lock.unlock()
            }

            lock.lock()
            let finalApiResp = apiResp
            let finalNetErr = netErr
            lock.unlock()

            guard let code = finalApiResp?.code, !code.isEmpty else {
                let errMsg = finalApiResp?.error ?? finalNetErr ?? "Failed to mint pairing code from local bridge."
                DispatchQueue.main.async {
                    completion(PairResponse(ok: false, pairUrl: nil, baseUrl: nil, isTailscale: false, ttlSeconds: nil, error: errMsg))
                }
                return
            }

            let ts = self.probeTailscaleIfNeeded(userspaceMode: userspaceMode, force: false, forceIfMissingUrl: true)
            let baseUrl = ts.url ?? "http://127.0.0.1:\(port)"
            let encoded = code.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? code
            let pairUrl = "\(baseUrl)/?pair=\(encoded)"
            let out = PairResponse(
                ok: true,
                pairUrl: pairUrl,
                baseUrl: baseUrl,
                isTailscale: ts.url != nil,
                ttlSeconds: finalApiResp?.ttlSeconds ?? 120,
                error: nil
            )
            DispatchQueue.main.async {
                completion(out)
            }
        }
    }
}

func makeQRCodeImage(from string: String, size: CGFloat = 224) -> NSImage? {
    guard let data = string.data(using: .utf8),
          let filter = CIFilter(name: "CIQRCodeGenerator") else {
        return nil
    }
    filter.setValue(data, forKey: "inputMessage")
    filter.setValue("M", forKey: "inputCorrectionLevel")
    guard let ciImage = filter.outputImage else { return nil }

    let rep = NSCIImageRep(ciImage: ciImage)
    let raw = NSImage(size: rep.size)
    raw.addRepresentation(rep)

    let out = NSImage(size: NSSize(width: size, height: size))
    out.lockFocus()
    NSColor.white.setFill()
    NSRect(x: 0, y: 0, width: size, height: size).fill()
    NSGraphicsContext.current?.imageInterpolation = .none
    raw.draw(
        in: NSRect(x: 10, y: 10, width: size - 20, height: size - 20),
        from: NSRect(origin: .zero, size: raw.size),
        operation: .copy,
        fraction: 1.0
    )
    out.unlockFocus()
    return out
}

func makeStatusDotImage(color: NSColor) -> NSImage {
    let size = NSSize(width: 10, height: 10)
    let img = NSImage(size: size)
    img.lockFocus()
    color.setFill()
    let path = NSBezierPath(ovalIn: NSRect(x: 1, y: 1, width: 8, height: 8))
    path.fill()
    img.unlockFocus()
    img.isTemplate = false
    return img
}

final class PairingWindowController: NSWindowController {
    private let qrImageView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "Pair your iPhone")
    private let subtitleLabel = NSTextField(wrappingLabelWithString: "")
    private let urlLabel = NSTextField(labelWithString: "")
    private let countdownLabel = NSTextField(labelWithString: "")
    private var currentBaseUrl: String = ""
    private var remainingSeconds: Int = 0
    private var countdownTimer: Timer?
    private let onRefresh: () -> Void

    init(onRefresh: @escaping () -> Void) {
        self.onRefresh = onRefresh
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 344, height: 446),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Pair iPhone — Relay"
        window.level = .floating
        window.isReleasedWhenClosed = false
        window.center()
        super.init(window: window)
        buildUI()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not supported")
    }

    private func buildUI() {
        guard let content = window?.contentView else { return }

        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 22, bottom: 20, right: 22)
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)

        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])

        titleLabel.font = NSFont.systemFont(ofSize: 17, weight: .semibold)
        subtitleLabel.font = NSFont.systemFont(ofSize: 12)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.alignment = .center

        let qrContainer = NSView()
        qrContainer.wantsLayer = true
        qrContainer.layer?.backgroundColor = NSColor.white.cgColor
        qrContainer.layer?.cornerRadius = 14
        qrContainer.layer?.borderWidth = 1
        qrContainer.layer?.borderColor = NSColor.separatorColor.cgColor
        qrContainer.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            qrContainer.widthAnchor.constraint(equalToConstant: 236),
            qrContainer.heightAnchor.constraint(equalToConstant: 236),
        ])

        qrImageView.translatesAutoresizingMaskIntoConstraints = false
        qrImageView.imageScaling = .scaleProportionallyUpOrDown
        qrContainer.addSubview(qrImageView)
        NSLayoutConstraint.activate([
            qrImageView.centerXAnchor.constraint(equalTo: qrContainer.centerXAnchor),
            qrImageView.centerYAnchor.constraint(equalTo: qrContainer.centerYAnchor),
            qrImageView.widthAnchor.constraint(equalToConstant: 220),
            qrImageView.heightAnchor.constraint(equalToConstant: 220),
        ])

        urlLabel.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .medium)
        urlLabel.textColor = .labelColor
        urlLabel.lineBreakMode = .byTruncatingMiddle

        countdownLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular)
        countdownLabel.textColor = .secondaryLabelColor

        let btnRow = NSStackView()
        btnRow.orientation = .horizontal
        btnRow.spacing = 8

        let refreshBtn = NSButton(title: "Refresh QR", target: self, action: #selector(handleRefresh))
        let copyBtn = NSButton(title: "Copy URL", target: self, action: #selector(handleCopy))
        let doneBtn = NSButton(title: "Done", target: self, action: #selector(handleDone))
        doneBtn.keyEquivalent = "\r"

        btnRow.addArrangedSubview(refreshBtn)
        btnRow.addArrangedSubview(copyBtn)
        btnRow.addArrangedSubview(doneBtn)

        stack.addArrangedSubview(titleLabel)
        stack.addArrangedSubview(subtitleLabel)
        stack.addArrangedSubview(qrContainer)
        stack.addArrangedSubview(urlLabel)
        stack.addArrangedSubview(countdownLabel)
        stack.addArrangedSubview(btnRow)
    }

    func display(pair: PairResponse) {
        guard let pairUrl = pair.pairUrl else { return }
        currentBaseUrl = pair.baseUrl ?? pairUrl
        qrImageView.image = makeQRCodeImage(from: pairUrl, size: 220)
        urlLabel.stringValue = currentBaseUrl

        if pair.isTailscale == true {
            subtitleLabel.stringValue = "Scan with iPhone Camera to sign in automatically, then tap Share → Add to Home Screen."
        } else {
            subtitleLabel.stringValue = "Tailscale URL not detected yet — showing local Mac URL. Connect Tailscale for iPhone access."
        }

        remainingSeconds = max(1, pair.ttlSeconds ?? 120)
        updateCountdownText()
        countdownTimer?.invalidate()
        countdownTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            if self.remainingSeconds > 0 {
                self.remainingSeconds -= 1
                self.updateCountdownText()
            } else {
                self.countdownTimer?.invalidate()
                self.countdownLabel.stringValue = "Code expired — click Refresh QR"
            }
        }

        window?.center()
        showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func updateCountdownText() {
        let mins = remainingSeconds / 60
        let secs = remainingSeconds % 60
        countdownLabel.stringValue = String(format: "Single-use pairing code expires in %d:%02d", mins, secs)
    }

    @objc private func handleRefresh() {
        onRefresh()
    }

    @objc private func handleCopy() {
        guard !currentBaseUrl.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(currentBaseUrl, forType: .string)
        countdownLabel.stringValue = "Copied permanent URL to clipboard"
    }

    @objc private func handleDone() {
        countdownTimer?.invalidate()
        close()
    }
}

private enum BarIconState: Equatable {
    case busy
    case live
    case partial
    case stopped
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private let menu = NSMenu()
    private let runner = ShellRunner()
    private lazy var statusProbe = NativeStatusProbe(runner: runner)
    private var status: BridgeStatus?
    private var busy = false
    private var isMenuOpen = false
    private var refreshInFlight = false
    private var pendingRefreshCallbacks: [() -> Void] = []
    private var lastBarIconState: BarIconState?
    private var pollTimer: Timer?
    private lazy var pairingWindow = PairingWindowController { [weak self] in
        self?.openPairingQR()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installStandardEditMenu()
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        menu.delegate = self
        statusItem.menu = menu
        updateBarIcon()

        refreshStatus(forceTailscale: true) { [weak self] in
            guard let self else { return }
            // Auto-start cleanly on launch if not already running so clicking the app "just works"
            if self.status?.running == false {
                self.startBridge(showQRAfter: false)
            }
        }

        pollTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            self?.refreshStatus(forceTailscale: false, completion: nil)
        }
    }

    private func installStandardEditMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        appMenuItem.submenu = NSMenu(title: "Relay")
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)

        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    func menuWillOpen(_ menu: NSMenu) {
        isMenuOpen = true
        rebuildMenu()
        refreshStatus(forceTailscale: true, completion: nil)
    }

    func menuDidClose(_ menu: NSMenu) {
        isMenuOpen = false
    }

    private func updateBarIcon() {
        guard let button = statusItem.button else { return }
        let nextState: BarIconState
        let color: NSColor
        if busy {
            nextState = .busy
            color = .systemBlue
        } else if let st = status, st.running {
            if st.cmuxReachable && st.tailscaleConnected {
                nextState = .live
                color = .systemGreen
            } else {
                nextState = .partial
                color = .systemOrange
            }
        } else {
            nextState = .stopped
            color = .tertiaryLabelColor
        }

        if let st = status, st.running {
            if let ver = st.bridgeVersion, !ver.isEmpty {
                button.toolTip = "Relay \(ver): Running"
            } else {
                button.toolTip = "Relay: Running"
            }
        } else {
            button.toolTip = "Relay: Stopped"
        }

        if nextState == lastBarIconState {
            return
        }
        lastBarIconState = nextState
        button.image = makeStatusDotImage(color: color)
        button.imagePosition = .imageLeading
        button.title = " Relay"
    }

    private func refreshStatus(forceTailscale: Bool, completion: (() -> Void)?) {
        if let completion {
            pendingRefreshCallbacks.append(completion)
        }
        if refreshInFlight {
            return
        }
        refreshInFlight = true
        statusProbe.fetchStatus(forceTailscale: forceTailscale) { [weak self] parsed in
            guard let self else { return }
            self.refreshInFlight = false
            self.status = parsed
            self.updateBarIcon()
            if self.isMenuOpen {
                self.rebuildMenu()
            }
            let callbacks = self.pendingRefreshCallbacks
            self.pendingRefreshCallbacks.removeAll()
            for cb in callbacks {
                cb()
            }
        }
    }

    private func rebuildMenu() {
        menu.removeAllItems()

        // Status Header
        let headline: String
        if busy {
            headline = "Updating Relay…"
        } else if let st = status {
            if !st.running {
                headline = "Stopped"
            } else if st.authCode == "forbidden_user" {
                headline = "Running — local health blocked by user allowlist"
            } else if !st.cmuxReachable {
                if st.cmuxErrorCode == "missing_socket" {
                    headline = "Running — open cmux.app"
                } else if st.cmuxErrorCode == "cmux_only" {
                    headline = "Running — switch cmux socket to Password mode"
                } else if st.cmuxErrorCode == "bad_password" || !st.hasCmuxPassword {
                    headline = "Running — cmux password needed"
                } else {
                    headline = "Running — cmux unreachable"
                }
            } else if !st.tailscaleConnected || st.tailscaleUrl == nil {
                headline = "Running locally — Tailscale offline"
            } else {
                headline = "Live — Ready on iPhone"
            }
        } else {
            headline = "Checking status…"
        }

        let headerItem = NSMenuItem(title: headline, action: nil, keyEquivalent: "")
        headerItem.isEnabled = false
        menu.addItem(headerItem)

        if let st = status {
            let versionText: String?
            if st.running {
                if let active = st.bridgeVersion, !active.isEmpty {
                    if let disk = st.repoVersion, !disk.isEmpty, disk != active {
                        versionText = "Active: \(active) (\(disk) on disk)"
                    } else {
                        versionText = "Active: \(active)"
                    }
                } else if let disk = st.repoVersion, !disk.isEmpty {
                    versionText = "Active: unknown (\(disk) on disk)"
                } else {
                    versionText = nil
                }
            } else if let disk = st.repoVersion, !disk.isEmpty {
                versionText = "Version: \(disk) (stopped)"
            } else {
                versionText = nil
            }

            if let versionText {
                let versionItem = NSMenuItem(title: versionText, action: nil, keyEquivalent: "")
                versionItem.isEnabled = false
                menu.addItem(versionItem)
            }
        }

        if let url = status?.tailscaleUrl, status?.running == true {
            let urlItem = NSMenuItem(title: url, action: #selector(copyUrl), keyEquivalent: "")
            urlItem.target = self
            menu.addItem(urlItem)
        }

        menu.addItem(.separator())

        // Primary Start / Stop Action
        if status?.running == true {
            let restartTitle: String
            if let active = status?.bridgeVersion, !active.isEmpty,
               let disk = status?.repoVersion, !disk.isEmpty, disk != active {
                restartTitle = "Restart Relay (→ \(disk))"
            } else {
                restartTitle = "Restart Relay"
            }
            let restartItem = NSMenuItem(title: restartTitle, action: #selector(handleRestart), keyEquivalent: "")
            restartItem.target = self
            restartItem.isEnabled = !busy
            menu.addItem(restartItem)

            let stopItem = NSMenuItem(title: "Stop Relay", action: #selector(handleStop), keyEquivalent: "")
            stopItem.target = self
            stopItem.isEnabled = !busy
            menu.addItem(stopItem)
        } else {
            let startItem = NSMenuItem(title: "Start Relay", action: #selector(handleStart), keyEquivalent: "")
            startItem.target = self
            startItem.isEnabled = !busy
            menu.addItem(startItem)
        }

        let pairItem = NSMenuItem(title: "Pair iPhone (QR Code)…", action: #selector(handlePairQR), keyEquivalent: "p")
        pairItem.target = self
        pairItem.isEnabled = !busy
        menu.addItem(pairItem)

        let awakeItem = NSMenuItem(title: "Keep Mac Awake (Caffeinate)", action: #selector(toggleCaffeinate), keyEquivalent: "k")
        awakeItem.target = self
        awakeItem.state = (status?.caffeinateActive == true) ? .on : .off
        awakeItem.isEnabled = !busy && (status?.running == true)
        menu.addItem(awakeItem)

        // Contextual Guided Fixes
        if let st = status, st.running, !st.cmuxReachable {
            menu.addItem(.separator())
            if st.cmuxErrorCode == "missing_socket" {
                let openCmux = NSMenuItem(title: "Open cmux.app", action: #selector(openCmuxApp), keyEquivalent: "")
                openCmux.target = self
                menu.addItem(openCmux)
            } else {
                let fixPw = NSMenuItem(title: "Fix: Set cmux Socket Password…", action: #selector(handleSetPassword), keyEquivalent: "")
                fixPw.target = self
                menu.addItem(fixPw)
            }
        }

        if let st = status, st.running, (!st.tailscaleConnected || st.tailscaleUrl == nil) {
            let fixTs = NSMenuItem(title: "Open Tailscale DNS / HTTPS Settings…", action: #selector(openTailscaleDns), keyEquivalent: "")
            fixTs.target = self
            menu.addItem(fixTs)
        }

        menu.addItem(.separator())

        // Quick Actions
        let copyUrlItem = NSMenuItem(title: "Copy Permanent URL", action: #selector(copyUrl), keyEquivalent: "c")
        copyUrlItem.target = self
        copyUrlItem.isEnabled = status?.tailscaleUrl != nil || status?.running == true
        menu.addItem(copyUrlItem)

        let copyTokenItem = NSMenuItem(title: "Copy Bridge Token", action: #selector(copyToken), keyEquivalent: "")
        copyTokenItem.target = self
        copyTokenItem.isEnabled = !(status?.bridgeToken.isEmpty ?? true)
        menu.addItem(copyTokenItem)

        let openBrowserItem = NSMenuItem(title: "Open in Mac Browser", action: #selector(openInBrowser), keyEquivalent: "")
        openBrowserItem.target = self
        openBrowserItem.isEnabled = status?.running == true
        menu.addItem(openBrowserItem)

        // Settings Submenu
        let settingsMenu = NSMenu()
        let setPw = NSMenuItem(title: "Set cmux Socket Password…", action: #selector(handleSetPassword), keyEquivalent: "")
        setPw.target = self
        settingsMenu.addItem(setPw)

        let setUser = NSMenuItem(title: "Restrict Tailscale User Email…", action: #selector(handleSetAllowedUser), keyEquivalent: "")
        setUser.target = self
        settingsMenu.addItem(setUser)

        settingsMenu.addItem(.separator())

        let userspaceItem = NSMenuItem(title: "Tailscale Userspace Mode (Mac VPN Coexistence)", action: #selector(toggleUserspace), keyEquivalent: "")
        userspaceItem.target = self
        userspaceItem.state = (status?.userspaceMode == true) ? .on : .off
        settingsMenu.addItem(userspaceItem)

        let autostartItem = NSMenuItem(title: "Start Bridge at Login", action: #selector(toggleAutostart), keyEquivalent: "")
        autostartItem.target = self
        autostartItem.state = (status?.autostart == true) ? .on : .off
        settingsMenu.addItem(autostartItem)

        settingsMenu.addItem(.separator())

        let tsKeysItem = NSMenuItem(title: "Open Tailscale Auth Keys…", action: #selector(openTailscaleKeys), keyEquivalent: "")
        tsKeysItem.target = self
        settingsMenu.addItem(tsKeysItem)

        let tsDnsItem = NSMenuItem(title: "Open Tailscale DNS / HTTPS Settings…", action: #selector(openTailscaleDns), keyEquivalent: "")
        tsDnsItem.target = self
        settingsMenu.addItem(tsDnsItem)

        let logItem = NSMenuItem(title: "View Bridge Log…", action: #selector(openLogFile), keyEquivalent: "")
        logItem.target = self
        settingsMenu.addItem(logItem)

        let settingsRoot = NSMenuItem(title: "Settings", action: nil, keyEquivalent: "")
        settingsRoot.submenu = settingsMenu
        menu.addItem(settingsRoot)

        menu.addItem(.separator())

        let stopQuitItem = NSMenuItem(title: "Stop Relay & Quit", action: #selector(handleStopAndQuit), keyEquivalent: "q")
        stopQuitItem.target = self
        menu.addItem(stopQuitItem)

        let quitOnlyItem = NSMenuItem(title: "Quit Menu Bar Only", action: #selector(handleQuitOnly), keyEquivalent: "")
        quitOnlyItem.target = self
        menu.addItem(quitOnlyItem)
    }

    private func showAlert(title: String, message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func startBridge(showQRAfter: Bool) {
        busy = true
        updateBarIcon()
        runner.run(["start"]) { [weak self] code, out, err in
            guard let self else { return }
            self.busy = false
            self.refreshStatus(forceTailscale: true) {
                if code != 0 {
                    self.showAlert(title: "Could not start Relay", message: (err + "\n" + out).trimmingCharacters(in: .whitespacesAndNewlines))
                    return
                }
                if showQRAfter {
                    self.openPairingQR()
                }
            }
        }
    }

    private func openPairingQR() {
        guard let st = status, st.running else {
            startBridge(showQRAfter: true)
            return
        }
        statusProbe.createPairingUrl(port: st.port, token: st.bridgeToken, userspaceMode: st.userspaceMode) { [weak self] pair in
            guard let self else { return }
            guard pair.ok else {
                self.showAlert(
                    title: "Could not create QR code",
                    message: (pair.error ?? "Failed to mint pairing code.").trimmingCharacters(in: .whitespacesAndNewlines)
                )
                return
            }
            self.pairingWindow.display(pair: pair)
        }
    }

    @objc private func handleStart() {
        startBridge(showQRAfter: false)
    }

    @objc private func handleRestart() {
        busy = true
        updateBarIcon()
        runner.run(["restart"]) { [weak self] code, out, err in
            guard let self else { return }
            self.busy = false
            self.refreshStatus(forceTailscale: true) {
                if code != 0 {
                    self.showAlert(title: "Could not restart Relay", message: (err + "\n" + out).trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
        }
    }

    @objc private func handleStop() {
        busy = true
        updateBarIcon()
        runner.run(["stop"]) { [weak self] _, _, _ in
            guard let self else { return }
            self.busy = false
            self.refreshStatus(forceTailscale: true, completion: nil)
        }
    }

    @objc private func handlePairQR() {
        openPairingQR()
    }

    @objc private func handleSetPassword() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Set cmux Socket Password"
        alert.informativeText = "In cmux → Settings → Automation, set Socket Control Mode to \"password\", copy the password, and paste it here."
        alert.addButton(withTitle: "Save & Restart")
        alert.addButton(withTitle: "Cancel")

        let input = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.placeholderString = "Paste cmux socket password"
        alert.accessoryView = input
        alert.window.initialFirstResponder = input

        if alert.runModal() == .alertFirstButtonReturn {
            let pw = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            busy = true
            updateBarIcon()
            // Pass password via environment variable so it never appears in process argv
            runner.run(["set-config", "CMUX_SOCKET_PASSWORD"], extraEnv: ["CMUX_CFG_VALUE": pw]) { [weak self] code, out, err in
                guard let self else { return }
                if code != 0 {
                    self.busy = false
                    self.refreshStatus(forceTailscale: false) {
                        self.showAlert(
                            title: "Could not save cmux password",
                            message: (err + "\n" + out).trimmingCharacters(in: .whitespacesAndNewlines)
                        )
                    }
                    return
                }
                if self.status?.running == true {
                    self.runner.run(["restart"]) { rCode, rOut, rErr in
                        self.busy = false
                        self.refreshStatus(forceTailscale: true) {
                            if rCode != 0 {
                                self.showAlert(
                                    title: "Password saved, restart failed",
                                    message: (rErr + "\n" + rOut).trimmingCharacters(in: .whitespacesAndNewlines)
                                )
                            }
                        }
                    }
                } else {
                    self.busy = false
                    self.refreshStatus(forceTailscale: false, completion: nil)
                }
            }
        }
    }

    @objc private func handleSetAllowedUser() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Restrict Tailscale User (Optional)"
        alert.informativeText = "Enter your Tailscale login email (e.g. you@example.com) to reject all other Tailnet users. Leave empty to allow any device with your token."
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")

        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.placeholderString = "you@example.com"
        alert.accessoryView = input
        alert.window.initialFirstResponder = input

        if alert.runModal() == .alertFirstButtonReturn {
            let email = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            busy = true
            updateBarIcon()
            runner.run(["set-config", "ALLOWED_TAILSCALE_USERS"], extraEnv: ["CMUX_CFG_VALUE": email]) { [weak self] code, out, err in
                guard let self else { return }
                if code != 0 {
                    self.busy = false
                    self.refreshStatus(forceTailscale: false) {
                        self.showAlert(
                            title: "Could not save allowed user",
                            message: (err + "\n" + out).trimmingCharacters(in: .whitespacesAndNewlines)
                        )
                    }
                    return
                }
                if self.status?.running == true {
                    self.runner.run(["restart"]) { rCode, rOut, rErr in
                        self.busy = false
                        self.refreshStatus(forceTailscale: true) {
                            if rCode != 0 {
                                self.showAlert(
                                    title: "Setting saved, restart failed",
                                    message: (rErr + "\n" + rOut).trimmingCharacters(in: .whitespacesAndNewlines)
                                )
                            }
                        }
                    }
                } else {
                    self.busy = false
                    self.refreshStatus(forceTailscale: false, completion: nil)
                }
            }
        }
    }

    @objc private func toggleUserspace() {
        let next = (status?.userspaceMode == true) ? "0" : "1"
        busy = true
        updateBarIcon()
        runner.run(["set-config", "USE_USERSPACE_TAILSCALE", next]) { [weak self] _, _, _ in
            guard let self else { return }
            if self.status?.running == true {
                self.runner.run(["restart"]) { code, out, err in
                    self.busy = false
                    self.refreshStatus(forceTailscale: true) {
                        if code != 0 {
                            self.showAlert(title: "Tailscale Userspace Mode", message: (err + "\n" + out).trimmingCharacters(in: .whitespacesAndNewlines))
                        }
                    }
                }
            } else {
                self.busy = false
                self.refreshStatus(forceTailscale: true, completion: nil)
            }
        }
    }

    @objc private func toggleAutostart() {
        let cmd = (status?.autostart == true) ? "uninstall-autostart" : "install-autostart"
        runner.run([cmd]) { [weak self] _, _, _ in
            self?.refreshStatus(forceTailscale: false, completion: nil)
        }
    }

    @objc private func toggleCaffeinate() {
        guard let st = status, st.running else { return }
        let nextEnabled = !st.caffeinateActive
        statusProbe.toggleCaffeinate(port: st.port, token: st.bridgeToken, enabled: nextEnabled) { [weak self] ok, errMsg in
            guard let self else { return }
            self.refreshStatus(forceTailscale: false) {
                if !ok, let errMsg {
                    self.showAlert(title: "Keep Mac Awake", message: errMsg.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
        }
    }

    @objc private func copyUrl() {
        let target = status?.tailscaleUrl ?? "http://127.0.0.1:\(status?.port ?? 4380)"
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(target, forType: .string)
    }

    @objc private func copyToken() {
        guard let token = status?.bridgeToken, !token.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(token, forType: .string)
    }

    @objc private func openCmuxApp() {
        let appUrl = URL(fileURLWithPath: "/Applications/cmux.app")
        if FileManager.default.fileExists(atPath: appUrl.path) {
            NSWorkspace.shared.openApplication(at: appUrl, configuration: NSWorkspace.OpenConfiguration()) { [weak self] _, _ in
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                    self?.refreshStatus(forceTailscale: false, completion: nil)
                }
            }
        } else {
            showAlert(title: "cmux.app not found", message: "Install cmux in /Applications/cmux.app (from https://cmux.com) and open it so its control socket is active.")
        }
    }

    @objc private func openInBrowser() {
        let target = status?.tailscaleUrl ?? "http://127.0.0.1:\(status?.port ?? 4380)"
        if let url = URL(string: target) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openTailscaleDns() {
        if let url = URL(string: "https://login.tailscale.com/admin/dns") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openTailscaleKeys() {
        if let url = URL(string: "https://login.tailscale.com/admin/settings/keys") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openLogFile() {
        guard let logPath = status?.logFile else { return }
        NSWorkspace.shared.open(URL(fileURLWithPath: logPath))
    }

    @objc private func handleStopAndQuit() {
        busy = true
        updateBarIcon()
        runner.run(["stop"]) { _, _, _ in
            NSApp.terminate(nil)
        }
    }

    @objc private func handleQuitOnly() {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
