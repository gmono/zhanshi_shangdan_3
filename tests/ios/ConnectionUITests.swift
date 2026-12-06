import XCTest
import CoreGraphics

final class ConnectionUITests: XCTestCase {
    func testConnectAndLoadOriginalTiles() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .landscapeRight
        let app = XCUIApplication(bundleIdentifier: "com.tauronic.kit")
        addUIInterruptionMonitor(withDescription: "局域网权限") { alert in
            for label in ["Allow", "允许", "OK", "好"] where alert.buttons[label].exists {
                alert.buttons[label].tap()
                return true
            }
            return false
        }
        app.launch()
        let landscape = expectation(for: NSPredicate { _, _ in
            let window = app.windows.firstMatch
            return window.exists && window.frame.width > window.frame.height
        }, evaluatedWith: app)
        XCTAssertEqual(XCTWaiter.wait(for: [landscape], timeout: 20), .completed, "应用未进入横屏")
        let exitButton = app.buttons["退出"]
        XCTAssertTrue(exitButton.waitForExistence(timeout: 40), "主页未显示退出按钮")
        waitUntilInteractive(exitButton, "退出")
        exitButton.tap()
        let cancelExit = app.buttons["取消"]
        XCTAssertTrue(cancelExit.waitForExistence(timeout: 10), "未显示退出确认弹框")
        XCTAssertEqual(app.state, .runningForeground, "尚未确认却退出了应用")
        cancelExit.tap()
        let connect = app.buttons["连接 Windows 大屏"]
        XCTAssertTrue(connect.waitForExistence(timeout: 40), "未显示连接入口")
        connect.tap()
        XCTAssertFalse(exitButton.exists, "设置页不能显示退出按钮")
        let address = app.textFields["Windows 地址"]
        XCTAssertTrue(address.waitForExistence(timeout: 15), "未显示 Windows 地址输入框")
        waitUntilInteractive(address, "Windows 地址")
        address.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 15), "Windows 地址输入框未取得软件键盘焦点")
        // WebView 输入框通过当前软件键盘输入，避免转场后的旧元素快照丢失焦点。
        app.typeText("127.0.0.1")
        app.buttons["保存连接"].tap()
        let permission = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if permission.waitForExistence(timeout: 3) {
            for label in ["Allow", "允许", "OK", "好"] where permission.buttons[label].exists {
                permission.buttons[label].tap()
                break
            }
        }
        let status = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "已连接")).firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 30), "未连接真实 Rust 同步服务")
        app.buttons["返回"].firstMatch.tap()
        XCTAssertTrue(app.buttons["图1"].waitForExistence(timeout: 60), "连接后未加载 Windows 原图目录")
        let firstMap = app.buttons["图1"]
        waitUntilInteractive(firstMap, "图1")
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: 15), "未找到原生 WebView")
        let splitStart = webView.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.2))
        let splitEnd = webView.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.2))
        splitStart.press(forDuration: 0.1, thenDragTo: splitEnd)
        capture(app, "已连接并加载三图")
        for number in 1...10 {
            let map = app.buttons["图\(number)"]
            waitUntilInteractive(map, "图\(number)")
            map.tap()
            let back = app.buttons["返回"].firstMatch
            XCTAssertTrue(back.waitForExistence(timeout: 15))
            XCTAssertFalse(exitButton.exists, "单图页不能显示退出按钮")
            sleep(2)
            capture(app, "原图\(number)")
            if number == 1 {
                webView.pinch(withScale: 1.8, velocity: 1)
                let panStart = webView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45))
                let panEnd = webView.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.5))
                panStart.press(forDuration: 0.1, thenDragTo: panEnd)
                capture(app, "原生双指缩放与平移")
            }
            waitUntilInteractive(back, "返回")
            back.tap()
            XCTAssertTrue(app.buttons["图1"].waitForExistence(timeout: 15))
        }
        waitUntilInteractive(exitButton, "退出")
        exitButton.tap()
        let confirmExit = app.buttons["确认退出"]
        XCTAssertTrue(confirmExit.waitForExistence(timeout: 10), "未显示确认退出按钮")
        confirmExit.tap()
        let stopped = expectation(for: NSPredicate { _, _ in app.state == .notRunning }, evaluatedWith: app)
        XCTAssertEqual(XCTWaiter.wait(for: [stopped], timeout: 15), .completed, "明确确认后应用未退出")
    }

    private func waitUntilInteractive(_ element: XCUIElement, _ name: String) {
        let ready = expectation(for: NSPredicate { _, _ in
            element.exists && element.isEnabled && element.isHittable && element.frame.width > 0 && element.frame.height > 0 && self.appFrameContains(element)
        }, evaluatedWith: element, handler: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 15), .completed, "Ionic 转场后按钮未恢复可点击：\(name)")
    }

    private func appFrameContains(_ element: XCUIElement) -> Bool {
        XCUIApplication(bundleIdentifier: "com.tauronic.kit").windows.firstMatch.frame.contains(element.frame)
    }

    override func tearDownWithError() throws {
        if let run = testRun, run.failureCount > 0 {
            let attachment = XCTAttachment(string: XCUIApplication(bundleIdentifier: "com.tauronic.kit").debugDescription)
            attachment.name = "失败时的窗口与控件坐标"
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        try super.tearDownWithError()
    }

    private func capture(_ app: XCUIApplication, _ name: String) {
        var screenshot = app.screenshot()
        let deadline = Date().addingTimeInterval(20)
        while !hasImagePixels(screenshot) && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.2)
            screenshot = app.screenshot()
        }
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertTrue(hasImagePixels(screenshot), "已读取瓦片但界面未画出测试原图：\(name)")
    }

    private func hasImagePixels(_ screenshot: XCUIScreenshot) -> Bool {
        guard let image = screenshot.image.cgImage,
              let context = CGContext(data: nil, width: image.width, height: image.height,
                  bitsPerComponent: 8, bytesPerRow: image.width * 4,
                  space: CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
              let raw = context.data else { return false }
        context.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(image.width), height: CGFloat(image.height)))
        let pixels = raw.assumingMemoryBound(to: UInt8.self)
        var samples = 0
        var colored = 0
        for y in stride(from: image.height / 6, to: image.height * 5 / 6, by: 8) {
            for x in stride(from: image.width / 20, to: image.width * 19 / 20, by: 8) {
                let offset = (y * image.width + x) * 4
                let channels = [Int(pixels[offset]), Int(pixels[offset + 1]), Int(pixels[offset + 2])]
                samples += 1
                if channels.max()! - channels.min()! > 50 { colored += 1 }
            }
        }
        return samples > 0 && Double(colored) / Double(samples) > 0.01
    }
}
