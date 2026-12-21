// Package screenshot captures PNG screenshots of web pages with a shared
// headless Chrome instance (Chrome DevTools Protocol via chromedp). Chrome is
// located automatically; V1_CHROME_PATH overrides the binary path.
package screenshot

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"

	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
)

var (
	mu            sync.Mutex // serializes captures; Chrome is shared
	allocCtx      context.Context
	allocCancel   context.CancelFunc
	browser       context.Context
	browserCancel context.CancelFunc
	started       bool
	startErr      error
)

const pageTimeout = 15 * time.Second

// ensureBrowser lazily starts the shared headless Chrome. The first call pays
// the launch cost; later calls reuse the running browser.
func ensureBrowser() (context.Context, error) {
	if started && browser != nil && browser.Err() == nil {
		return browser, startErr
	}
	if started {
		resetBrowserLocked()
	}
	started = true
	opts := append([]chromedp.ExecAllocatorOption{},
		chromedp.DefaultExecAllocatorOptions[:]...,
	)
	opts = append(opts,
		chromedp.Flag("disable-gpu", true),
		chromedp.Flag("hide-scrollbars", true),
		chromedp.Flag("disable-dev-shm-usage", true),
	)
	if p := os.Getenv("V1_CHROME_PATH"); p != "" {
		opts = append(opts, chromedp.ExecPath(p))
	}
	allocCtx, allocCancel = chromedp.NewExecAllocator(context.Background(), opts...)
	browser, browserCancel = chromedp.NewContext(allocCtx)
	startErr = chromedp.Run(browser)
	if startErr != nil {
		resetBrowserLocked()
	}
	return browser, startErr
}

// Prewarm starts the shared headless Chrome in the background so the first
// Capture or RenderText does not pay the launch cost. A failure is left for
// the first real capture to retry and report.
func Prewarm() error {
	mu.Lock()
	defer mu.Unlock()
	_, err := ensureBrowser()
	return err
}

// resetBrowserLocked tears down the shared browser so a crashed or wedged
// Chrome never poisons every later capture with "context canceled".
func resetBrowserLocked() {
	if browserCancel != nil {
		browserCancel()
		browserCancel = nil
	}
	if allocCancel != nil {
		allocCancel()
		allocCancel = nil
	}
	allocCtx = nil
	browser = nil
	started = false
	startErr = nil
}

// navigate starts a navigation without waiting for the load event. Next.js
// dev servers can hold the initial document open while compiling, so waiting
// for load used to time out and leave the screenshot tool stuck on the last
// page; waiting for body readiness after the navigation command avoids that.
func navigate(url string) chromedp.Action {
	return chromedp.ActionFunc(func(ctx context.Context) error {
		_, _, errorText, _, err := page.Navigate(url).Do(ctx)
		if err != nil {
			return err
		}
		if errorText != "" {
			return fmt.Errorf("page load error: %s", errorText)
		}
		return nil
	})
}

// runInTab runs actions in a fresh tab, bounded by pageTimeout and the
// caller's cancellation.
func runInTab(ctx context.Context, actions ...chromedp.Action) error {
	tabCtx, cancelTab := chromedp.NewContext(browser)
	defer cancelTab()
	runCtx, cancel := context.WithTimeout(tabCtx, pageTimeout)
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	return chromedp.Run(runCtx, actions...)
}

// Capture navigates to url in a fresh tab at 1280x800 and returns a PNG
// screenshot of the viewport.
func Capture(ctx context.Context, url string) ([]byte, error) {
	mu.Lock()
	defer mu.Unlock()
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := ensureBrowser(); err != nil {
			lastErr = fmt.Errorf("starting headless Chrome (set V1_CHROME_PATH to a Chrome/Chromium binary): %w", err)
			resetBrowserLocked()
		} else {
			var png []byte
			lastErr = runInTab(ctx,
				chromedp.EmulateViewport(1280, 800),
				navigate(url),
				chromedp.WaitReady("body", chromedp.ByQuery),
				// SPA dev servers render asynchronously — give the app a moment
				// to mount and run its first effects before shooting.
				chromedp.Sleep(1500*time.Millisecond),
				chromedp.CaptureScreenshot(&png),
			)
			if lastErr == nil {
				return png, nil
			}
			resetBrowserLocked()
		}
		if attempt == 1 || ctx.Err() != nil {
			break
		}
	}
	if errors.Is(lastErr, context.DeadlineExceeded) {
		return nil, fmt.Errorf("screenshot timed out (preview did not finish loading)")
	}
	return nil, lastErr
}

// RenderText navigates to url in a fresh tab and returns the rendered page's
// HTML (document.documentElement.outerHTML) after the app has had a moment
// to mount and hydrate — for extracting text from JS-rendered pages whose
// static response carries no content.
func RenderText(ctx context.Context, url string) (string, error) {
	mu.Lock()
	defer mu.Unlock()
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := ensureBrowser(); err != nil {
			lastErr = fmt.Errorf("starting headless Chrome (set V1_CHROME_PATH to a Chrome/Chromium binary): %w", err)
			resetBrowserLocked()
		} else {
			var html string
			lastErr = runInTab(ctx,
				chromedp.EmulateViewport(1280, 800),
				navigate(url),
				chromedp.WaitReady("body", chromedp.ByQuery),
				chromedp.Sleep(2000*time.Millisecond),
				chromedp.Evaluate(`document.documentElement.outerHTML`, &html),
			)
			if lastErr == nil {
				return html, nil
			}
			resetBrowserLocked()
		}
		if attempt == 1 || ctx.Err() != nil {
			break
		}
	}
	if errors.Is(lastErr, context.DeadlineExceeded) {
		return "", fmt.Errorf("page render timed out (page did not finish loading)")
	}
	return "", lastErr
}
