"""对已构建 H5 产物执行独立浏览器验收。所有 HTTP 响应来自本地测试夹具。"""
import asyncio
import json
import hashlib
import mimetypes
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright, expect

ORIGIN = "https://eva.invalid"
BUILD = Path(os.getenv("EVA_H5_BUILD") or Path(__file__).resolve().parents[1] / "unpackage/dist/build/h5").resolve()


async def main():
    assert (BUILD / "index.html").is_file(), "先构建 H5"
    seen = []
    errors = []
    offline_logout = False
    stale_reads = 0
    stale_logouts = 0
    refresh_expired = False
    expected_password = "test-only"
    user = {"user_info": {"account": "fixture", "name": "示例用户"}}

    async def serve(route):
        nonlocal stale_reads, stale_logouts
        req = route.request
        url = urlsplit(req.url)
        if url.netloc != "eva.invalid":
            await route.abort()
            return
        if url.path.startswith("/api/"):
            seen.append((req.method, url.path))
            assert "authorization" not in req.headers
            headers = {"Content-Type": "application/json"}
            cookies = await req.header_value("cookie") or ""
            if stale_reads and url.path == "/api/auth/session":
                stale_reads -= 1
                headers["X-EVA-Auth-Rejected"] = "1"
                await route.fulfill(status=200, headers=headers,
                                    body=json.dumps({"success": False, "code": "0x000-00005"}))
                return
            if url.path == "/api/auth/login":
                assert req.method == "POST" and req.headers.get("x-eva-request") == "1"
                account = req.post_data_json["account"]
                assert account in {"fixture", "other"}
                assert req.post_data_json == {"account": account, "password": hashlib.md5(expected_password.encode("utf8")).hexdigest()}
                headers["Set-Cookie"] = f"eva_test={account}; Path=/; HttpOnly; Secure; SameSite=Strict"
                body = {"success": True, "code": "0003", "data": {**user, "user_info": {"account": account, "name": "示例用户"}}}
            elif url.path == "/api/auth/getAlpha" and "eva_test=" in cookies:
                assert req.method == "POST" and req.headers.get("x-eva-request") == "1"
                if refresh_expired:
                    body = {"success": False, "code": "0x000-00005", "data": None}
                else:
                    body = {"success": True, "code": "0000", "data": None}
            elif url.path == "/api/auth/logout":
                assert req.method == "POST" and "eva_test=" in cookies
                if stale_logouts:
                    stale_logouts -= 1
                    await route.fulfill(status=401, headers=headers,
                                        body=json.dumps({"success": False, "code": "0x000-00005"}))
                    return
                if offline_logout:
                    await route.fulfill(status=503, headers=headers, body=json.dumps({"success": False, "code": "unavailable"}))
                    return
                headers["Set-Cookie"] = "eva_test=; Path=/; HttpOnly; Secure; Max-Age=0"
                body = {"success": True, "code": "0000", "data": None}
            elif url.path == "/api/auth/session" and "eva_test=" in cookies:
                account = "other" if "eva_test=other" in cookies else "fixture"
                body = {"success": True, "code": "0000", "data": {**user, "user_info": {"account": account, "name": "示例用户"}}}
            else:
                body = {"success": False, "code": "0x000-00005", "data": None}
                await route.fulfill(status=401, headers=headers, body=json.dumps(body))
                return
            await route.fulfill(status=200, headers=headers, body=json.dumps(body))
            return
        asset = (BUILD / url.path.lstrip("/")).resolve()
        if not asset.is_relative_to(BUILD) or not asset.is_file():
            if Path(url.path).suffix:
                await route.fulfill(status=404)
                return
            asset = BUILD / "index.html"
        mime = {".js": "application/javascript", ".css": "text/css"}.get(asset.suffix)
        await route.fulfill(content_type=mime or mimetypes.guess_type(str(asset))[0] or "application/octet-stream",
                            body=asset.read_bytes())

    async with async_playwright() as pw:
        browser = await pw.chromium.launch(channel=os.getenv("EVA_TEST_BROWSER", "msedge"), headless=True)
        context = await browser.new_context(locale="zh-CN", service_workers="block")
        await context.route("**/*", serve)
        page = await context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(9000)
        try:
            await page.goto(ORIGIN)
            await page.locator("input").nth(0).fill("fixture")
            await page.locator("input").nth(1).fill("test-only")
            await page.get_by_text("登录", exact=True).last.click()
            await expect(page.get_by_text("Welcome", exact=True)).to_be_visible()
            assert "eva_test" not in await page.evaluate("document.cookie")
            await page.reload()
            await expect(page.get_by_text("Welcome", exact=True)).to_be_visible()
            await page.get_by_text("我的", exact=True).last.click()
            await expect(page.get_by_text("fixture", exact=True)).to_be_visible()
            await page.get_by_text("退出登录", exact=True).click()
            await expect(page.get_by_text("欢迎登录", exact=True)).to_be_visible()
            count = len(seen)
            await page.reload()
            await expect(page.get_by_text("欢迎登录", exact=True)).to_be_visible()
            assert len(seen) == count
            expected_password = "中文口令🙂"
            # 传输失败时 HttpOnly Cookie 会保留，本地标记必须禁止静默恢复。
            await page.locator("input").nth(0).fill("fixture")
            await page.locator("input").nth(1).fill(expected_password)
            await page.get_by_text("登录", exact=True).last.click()
            await expect(page.get_by_text("Welcome", exact=True)).to_be_visible()
            await page.get_by_text("我的",exact=True).last.click()
            offline_logout = True
            await page.get_by_text("退出登录", exact=True).click()
            await expect(page.get_by_text("欢迎登录", exact=True)).to_be_visible()
            count = len(seen)
            await page.reload()
            await expect(page.get_by_text("已在本机退出，服务端撤销尚未确认", exact=True)).to_be_visible()
            assert len(seen) == count
            await page.locator("input").nth(0).fill("fixture")
            await page.locator("input").nth(1).fill(expected_password)
            async with page.expect_response(lambda r: r.url.endswith("/api/auth/logout") and r.status == 503):
                await page.get_by_text("登录", exact=True).last.click()
            assert seen[count:] == [("POST", "/api/auth/logout")]
            offline_logout = False
            await page.get_by_text("登录", exact=True).last.click()
            await expect(page.get_by_text("Welcome",exact=True)).to_be_visible()
            assert seen[count:count+3] == [("POST","/api/auth/logout"),("POST","/api/auth/logout"),("POST","/api/auth/login")]
            await page.get_by_text("我的",exact=True).last.click()
            await expect(page.get_by_text("fixture",exact=True)).to_be_visible()
            other = await context.new_page()
            await other.goto(ORIGIN)
            await expect(other.get_by_text("Welcome",exact=True)).to_be_visible()
            await other.get_by_text("我的",exact=True).last.click()
            await other.get_by_text("退出登录",exact=True).click()
            await expect(page.get_by_text("欢迎登录",exact=True)).to_be_visible()
            await other.locator("input").nth(0).fill("other")
            await other.locator("input").nth(1).fill(expected_password)
            await other.get_by_text("登录",exact=True).last.click()
            await expect(other.get_by_text("Welcome",exact=True)).to_be_visible()
            await expect(page.get_by_text("Welcome",exact=True)).to_be_visible()
            await page.get_by_text("我的",exact=True).last.click()
            await expect(page.get_by_text("other",exact=True)).to_be_visible()
            await expect(page.get_by_text("fixture",exact=True)).to_have_count(0)
            print("H5 多标签身份切换通过")
            await other.close()
            stale_reads = 1
            count = len(seen)
            await page.reload()
            await expect(page.get_by_text("other", exact=True)).to_be_visible()
            expected = [("GET", "/api/auth/session")] * 2
            expected.insert(1, ("POST", "/api/auth/getAlpha"))
            assert seen[count:count+len(expected)] == expected
            stale_reads = 2
            refresh_expired = True
            count = len(seen)
            await page.reload()
            await expect(page.get_by_text("欢迎登录",exact=True)).to_be_visible()
            assert seen[count:count+len(expected)] == expected
            assert all(path != "/api/auth/logout" for _, path in seen[count:])
            await page.locator("input").nth(0).fill("fixture")
            await page.locator("input").nth(1).fill(expected_password)
            count = len(seen)
            await page.get_by_text("登录",exact=True).last.click()
            await expect(page.get_by_text("Welcome",exact=True)).to_be_visible()
            assert seen[count] == ("POST","/api/auth/login")
            await page.get_by_text("我的", exact=True).last.click()
            await expect(page.get_by_text("fixture", exact=True)).to_be_visible()
            count = len(seen)
            stale_logouts = 2
            stale_reads = 2
            await page.get_by_text("退出登录", exact=True).click()
            await expect(page.get_by_text("欢迎登录", exact=True)).to_be_visible()
            await page.locator("input").nth(0).fill("fixture")
            await page.locator("input").nth(1).fill(expected_password)
            await page.get_by_text("登录", exact=True).last.click()
            await expect(page.get_by_text("Welcome", exact=True)).to_be_visible()
            assert seen[count:count+5] == [
                ("POST", "/api/auth/logout"), ("GET", "/api/auth/session"),
                ("POST", "/api/auth/logout"), ("GET", "/api/auth/session"),
                ("POST", "/api/auth/login")]
            print("H5", "jwt", "复核有效与失效两条路径通过")
            print("H5 Edge 登录、HttpOnly 恢复、资料及在线/离线退出通过", seen)
        except AssertionError:
            print("失败前路径", seen)
            print("测试标签路由", [tab.url for tab in context.pages])
            raise
        finally:
            if errors:
                print("浏览器错误", errors)
            await browser.close()
        assert not errors


if __name__ == "__main__":
    asyncio.run(main())
