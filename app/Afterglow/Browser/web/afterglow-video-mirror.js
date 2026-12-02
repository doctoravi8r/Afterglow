// Video mirror and full screen, injected at document start into every frame.
//
// The browser window in the scene is a picture of the page taken with WKWebView.takeSnapshot
// (WebTab.swift). WebKit leaves hardware-decoded video out of those pictures, so a playing
// video showed as a black box with its sound playing (2026-12-01). Canvases are in the
// pictures, so each playing video is copied into a canvas laid over it. The canvas takes no
// input: taps and the page's controls still reach the page. Drawing a cross-origin video only
// taints the canvas; nothing here reads its pixels.
//
// Full screen is off in the web view (Browser keeps video inline), so a player's full-screen
// button did nothing. Here it is answered instead: a video with an http(s) source goes to the
// app's own player (Browser "videofullscreen"), which also shows SBS, 360 and 180; a stream the
// page builds itself (a blob: source, as YouTube's) fills the browser window, and a player in
// a frame asks the frames above it to fill the window with that frame.
//
// Logs [Afterglow] lines, which reach the app's log.

(function () {
  'use strict';
  if (window.__afterglowVideoMirror) return;
  window.__afterglowVideoMirror = true;

  var MAX_WIDTH = 1920;
  var lastVideo = null;           // the video played last, in the document or not
  var inSession = false;          // an immersive session has the screen: nothing to copy
  var mirrors = new Map();        // video -> mirror
  var logged = new WeakSet();

  function post(body) {
    try { window.webkit.messageHandlers.afterglow.postMessage(body); } catch (e) { /* no app */ }
  }
  function say(text) { try { console.log('[Afterglow] ' + text); } catch (e) { /* no console */ } }

  // A stream the page builds itself (hls.js and the like, a blob: source) still comes from an HLS
  // playlist: note the last one the page fetched, which the app's player can play directly.
  var manifest = null;
  function noteUrl(u) {
    try {
      var text = String(u && u.url ? u.url : u);
      if (/\.m3u8(\?|#|$)/i.test(text)) {
        var abs = new URL(text, location.href).href;
        if (abs !== manifest) { manifest = abs; say('HLS playlist seen: ' + abs.split('?')[0].slice(0, 120)); }
      }
    } catch (e) { /* not a URL */ }
  }
  (function () {
    var open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) { noteUrl(url); return open.apply(this, arguments); };
    if (window.fetch) {
      var nativeFetch = window.fetch;
      window.fetch = function (input) { noteUrl(input); return nativeFetch.apply(this, arguments); };
    }
  })();

  // What the app's player can be given for this video, if anything.
  function playableUrl(video) {
    var kind = sourceKind(video);
    if (kind === 'file' || kind === 'hls') return video.currentSrc || video.src;
    if (kind === 'stream' && manifest) return manifest;
    return null;
  }

  // VR sites' videos are mostly 180-degree side by side: say so to the player's format guess.
  function formatHint() {
    var text = (document.title + ' ' + location.host).toLowerCase();
    return /(^|[^a-z])vr|vr($|[^a-z])|180|360|sbs|3d/.test(text) ? 'vr' : '';
  }

  function sourceKind(video) {
    var src = video.currentSrc || video.src || '';
    if (video.mediaKeys || video.webkitKeys) return 'protected';
    if (/^blob:/i.test(src)) return 'stream';
    if (/^https?:/i.test(src)) return /\.m3u8(\?|$)/i.test(src) ? 'hls' : 'file';
    return src ? 'other' : 'none';
  }

  // ---- Finding videos, in the document and in open shadow roots -------------------------------

  function eachVideo(root, fn, depth) {
    if (!root || depth > 6) return;
    var videos = root.querySelectorAll ? root.querySelectorAll('video') : [];
    for (var i = 0; i < videos.length; i++) fn(videos[i]);
    var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) eachVideo(all[j].shadowRoot, fn, depth + 1);
  }

  // ---- The mirror -----------------------------------------------------------------------------

  function containingOrigin(canvas) {
    var op = canvas.offsetParent;
    if (!op || op === document.body || op === document.documentElement) {
      var bodyStyle = op ? getComputedStyle(op).position : 'static';
      if (!op || bodyStyle === 'static') return { left: -window.scrollX, top: -window.scrollY };
    }
    var r = op.getBoundingClientRect();
    return { left: r.left + op.clientLeft - op.scrollLeft, top: r.top + op.clientTop - op.scrollTop };
  }

  function place(video, mirror) {
    var parent = video.parentNode;
    if (!parent) return;
    if (mirror.canvas.parentNode !== parent || mirror.canvas.previousSibling !== video)
      parent.insertBefore(mirror.canvas, video.nextSibling);
    var rect = video.getBoundingClientRect();
    var style = mirror.canvas.style;
    var videoStyle = getComputedStyle(video);
    var visible = rect.width > 1 && rect.height > 1 && videoStyle.visibility !== 'hidden' && videoStyle.display !== 'none';
    style.display = visible ? 'block' : 'none';
    if (mirror.bar && mirror.bar.parentNode !== parent) parent.insertBefore(mirror.bar, mirror.canvas.nextSibling);
    if (!visible) { if (mirror.bar) mirror.bar.style.display = 'none'; return false; }
    var fixed = videoStyle.position === 'fixed';
    setBox(mirror.canvas, rect.left, rect.top, rect.width, rect.height, fixed);
    style.zIndex = videoStyle.zIndex;
    style.objectFit = videoStyle.objectFit || 'contain';
    style.borderRadius = videoStyle.borderRadius;
    if (mirror.bar) {
      var target = mirror.target || video;
      var shown = !!mirror.bar && barWanted(target);
      mirror.bar.style.display = shown ? 'flex' : 'none';
      if (shown) {
        setBox(mirror.bar, rect.left, rect.top, rect.width, Math.min(52, rect.height), fixed);
        mirror.bar.style.zIndex = videoStyle.zIndex;
        updateBar(target, mirror);
      }
    }
    return true;
  }

  // Lays an element of ours over a viewport rectangle, from its own containing block.
  function setBox(el, left, top, width, height, fixed) {
    var style = el.style;
    if (fixed) {
      style.position = 'fixed';
      style.left = left + 'px';
      style.top = top + 'px';
    } else {
      style.position = 'absolute';
      var origin = containingOrigin(el);
      style.left = (left - origin.left) + 'px';
      style.top = (top - origin.top) + 'px';
    }
    style.width = width + 'px';
    style.height = height + 'px';
  }

  function draw(video, mirror) {
    mirror.lastDraw = Date.now();
    if (!video.videoWidth || !video.videoHeight) return;
    var width = Math.min(video.videoWidth, MAX_WIDTH);
    var height = Math.round(width * video.videoHeight / video.videoWidth);
    if (mirror.canvas.width !== width || mirror.canvas.height !== height) {
      mirror.canvas.width = width;
      mirror.canvas.height = height;
    }
    if (!place(video, mirror)) return;  // out of sight (a VR player's hidden video): no copying
    try {
      mirror.context.drawImage(video, 0, 0, width, height);
      mirror.frames++;
    } catch (e) {
      if (!mirror.failed) { mirror.failed = true; say('video mirror could not draw: ' + e); }
    }
  }

  function schedule(video, mirror) {
    if (video.paused || video.ended || !mirrors.has(video)) return;
    if (video.requestVideoFrameCallback && !mirror.noFrameCallbacks) {
      mirror.frameHandle = video.requestVideoFrameCallback(function () {
        mirror.frameHandle = 0;
        draw(video, mirror);
        schedule(video, mirror);
      });
    } else {
      mirror.timerHandle = setTimeout(function () {
        mirror.timerHandle = 0;
        draw(video, mirror);
        schedule(video, mirror);
      }, 33);
    }
  }

  function attach(video) {
    var kind = sourceKind(video);
    if (!logged.has(video)) {
      logged.add(video);
      say('video ' + kind + ' ' + video.videoWidth + 'x' + video.videoHeight + ' on ' + location.host +
          (kind === 'protected' ? ' (DRM: the system keeps its picture out of reach)' : ''));
    }
    var mirror = mirrors.get(video);
    if (!mirror) {
      var canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.dataset.afterglowVideoMirror = '';
      canvas.style.cssText = 'position:absolute;pointer-events:none;margin:0;padding:0;border:0;background:#000;display:none;';
      mirror = { canvas: canvas, context: canvas.getContext('2d'), frameHandle: 0, timerHandle: 0,
                 lastDraw: 0, frames: 0, failed: false, noFrameCallbacks: false, bar: null };
      mirror.bar = makeBar(video, mirror);
      mirrors.set(video, mirror);
    }
    if (!mirror.frameHandle && !mirror.timerHandle) {
      draw(video, mirror);
      schedule(video, mirror);
    }
  }

  function stop(video) {
    var mirror = mirrors.get(video);
    if (!mirror) return;
    if (mirror.frameHandle && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(mirror.frameHandle);
    if (mirror.timerHandle) clearTimeout(mirror.timerHandle);
    mirror.frameHandle = mirror.timerHandle = 0;
    draw(video, mirror);  // a paused video is still missing from the picture: keep its last frame
  }

  function detach(video) {
    var mirror = mirrors.get(video);
    if (!mirror) return;
    stop(video);
    if (mirror.canvas.parentNode) mirror.canvas.parentNode.removeChild(mirror.canvas);
    if (mirror.bar && mirror.bar.parentNode) mirror.bar.parentNode.removeChild(mirror.bar);
    mirrors.delete(video);
  }

  // Media events don't bubble and don't leave shadow trees: listen in the capture phase, hook
  // play(), and look again every half second for anything that started another way.
  ['playing', 'play'].forEach(function (name) {
    document.addEventListener(name, function (e) {
      if (e.target instanceof HTMLVideoElement) { lastVideo = e.target; attach(e.target); }
    }, true);
  });
  document.addEventListener('pause', function (e) { if (e.target instanceof HTMLVideoElement) stop(e.target); }, true);
  document.addEventListener('seeked', function (e) { var m = mirrors.get(e.target); if (m) draw(e.target, m); }, true);
  document.addEventListener('emptied', function (e) { if (e.target instanceof HTMLVideoElement) detach(e.target); }, true);
  var nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    var result = nativePlay.apply(this, arguments);
    var video = this;
    if (video instanceof HTMLVideoElement) {
      lastVideo = video;
      if (result && result.then) result.then(function () { attach(video); }, function () {});
      else setTimeout(function () { attach(video); }, 0);
    }
    return result;
  };

  setInterval(function () {
    eachVideo(document, function (video) {
      if (!video.paused && !video.ended && video.readyState >= 2) attach(video);
    }, 0);
    mirrors.forEach(function (mirror, video) {
      if (!video.isConnected) { detach(video); return; }
      place(video, mirror);
      // Frame callbacks can stop arriving for a video WebKit thinks is out of sight: fall back
      // on a timer when a playing video hasn't been drawn for a second.
      if (!video.paused && Date.now() - mirror.lastDraw > 1000 && !mirror.noFrameCallbacks) {
        mirror.noFrameCallbacks = true;
        if (mirror.frameHandle && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(mirror.frameHandle);
        mirror.frameHandle = 0;
        say('video frame callbacks stalled; drawing on a timer');
        schedule(video, mirror);
      }
    });
  }, 500);

  // ---- Full screen ----------------------------------------------------------------------------

  var fullElement = null;
  var saved = null;
  var FILL = 'position:fixed!important;left:0!important;top:0!important;right:auto!important;bottom:auto!important;' +
             'width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;' +
             'margin:0!important;border:0!important;transform:none!important;z-index:2147483647!important;background:#000!important;';

  function fireChange(target) {
    ['fullscreenchange', 'webkitfullscreenchange'].forEach(function (name) {
      try { (target && target.isConnected ? target : document).dispatchEvent(new Event(name, { bubbles: true, composed: true })); }
      catch (e) { /* old engine */ }
    });
  }

  function fill(element) {
    if (fullElement === element) return;
    if (fullElement) unfill();
    fullElement = element;
    saved = { style: element.getAttribute('style'), html: document.documentElement.style.overflow, inner: null, innerStyle: null,
              ancestors: [] };
    // An ancestor with a transform, filter, perspective or containment makes position:fixed
    // relative to itself, and the "full screen" box would sit inside it: lift those while filled.
    for (var a = element.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      var cs = getComputedStyle(a);
      if (cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none' ||
          /paint|layout|strict|content/.test(cs.contain || '') || /transform|filter|perspective/.test(cs.willChange || '')) {
        saved.ancestors.push({ el: a, style: a.getAttribute('style') });
        a.setAttribute('style', (a.getAttribute('style') || '') + ';transform:none!important;filter:none!important;' +
          'perspective:none!important;contain:none!important;will-change:auto!important;');
      }
    }
    element.setAttribute('style', (saved.style || '') + ';' + FILL);
    if (element instanceof HTMLVideoElement) {
      element.style.setProperty('object-fit', 'contain', 'important');
    } else {
      // A player's box filled: its video too, or a video sized in pixels stays small in it.
      var inner = videoIn(element);
      if (inner) {
        saved.inner = inner;
        saved.innerStyle = inner.getAttribute('style');
        inner.setAttribute('style', (saved.innerStyle || '') + ';width:100%!important;height:100%!important;' +
          'max-width:none!important;max-height:none!important;object-fit:contain!important;');
      }
    }
    document.documentElement.style.overflow = 'hidden';
    window.scrollTo(0, 0);
    fireChange(element);
    mirrors.forEach(function (m, v) { place(v, m); });
    if (window !== window.top) try { window.parent.postMessage({ __afterglowFill: true }, '*'); } catch (e) { /* detached */ }
    else post({ event: 'videofill', on: true });
  }

  function unfill() {
    if (!fullElement) return;
    var element = fullElement;
    if (saved.style === null) element.removeAttribute('style'); else element.setAttribute('style', saved.style);
    if (saved.inner) {
      if (saved.innerStyle === null) saved.inner.removeAttribute('style'); else saved.inner.setAttribute('style', saved.innerStyle);
    }
    saved.ancestors.forEach(function (x) {
      if (x.style === null) x.el.removeAttribute('style'); else x.el.setAttribute('style', x.style);
    });
    document.documentElement.style.overflow = saved.html;
    fullElement = null;
    saved = null;
    fireChange(element);
    mirrors.forEach(function (m, v) { place(v, m); });
    if (window !== window.top) try { window.parent.postMessage({ __afterglowFill: false }, '*'); } catch (e) { /* detached */ }
    else post({ event: 'videofill', on: false });
  }

  // A frame below asks for the window: fill it with that frame's element here, and on up.
  window.addEventListener('message', function (e) {
    if (!e.data || typeof e.data.__afterglowFill !== 'boolean') return;
    var frames = document.querySelectorAll('iframe, frame');
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow === e.source) {
        if (e.data.__afterglowFill) fill(frames[i]); else if (fullElement === frames[i]) unfill();
        return;
      }
    }
  });

  function videoIn(element) {
    if (element instanceof HTMLVideoElement) return element;
    var found = null;
    eachVideo(element, function (v) { if (!found || (!v.paused && found.paused)) found = v; }, 0);
    if (!found && element.shadowRoot) eachVideo(element.shadowRoot, function (v) { if (!found) found = v; }, 0);
    return found;
  }

  function requestFull(element) {
    var video = videoIn(element);
    var kind = video ? sourceKind(video) : 'none';
    if (video && (kind === 'file' || kind === 'hls')) {
      say('full screen: ' + kind + ' video to the app player');
      try { video.pause(); } catch (e) { /* fine */ }
      post({ event: 'videofullscreen', src: video.currentSrc || video.src, title: document.title || '', hint: formatHint() });
      return Promise.resolve();
    }
    say('full screen: ' + kind + ' video fills the window');
    fill(element);
    return Promise.resolve();
  }

  function exitFull() { unfill(); return Promise.resolve(); }

  function define(target, name, value) {
    try { Object.defineProperty(target, name, { configurable: true, writable: true, value: value }); } catch (e) { /* sealed */ }
  }
  function getter(target, name, get) {
    try { Object.defineProperty(target, name, { configurable: true, get: get }); } catch (e) { /* sealed */ }
  }

  define(Element.prototype, 'requestFullscreen', function () { return requestFull(this); });
  define(Element.prototype, 'webkitRequestFullscreen', function () { return requestFull(this); });
  define(Element.prototype, 'webkitRequestFullScreen', function () { return requestFull(this); });
  define(HTMLVideoElement.prototype, 'webkitEnterFullscreen', function () { return requestFull(this); });
  define(HTMLVideoElement.prototype, 'webkitEnterFullScreen', function () { return requestFull(this); });
  define(HTMLVideoElement.prototype, 'webkitExitFullscreen', exitFull);
  define(Document.prototype, 'exitFullscreen', exitFull);
  define(Document.prototype, 'webkitExitFullscreen', exitFull);
  define(Document.prototype, 'webkitCancelFullScreen', exitFull);
  getter(Document.prototype, 'fullscreenElement', function () { return fullElement; });
  getter(Document.prototype, 'webkitFullscreenElement', function () { return fullElement; });
  getter(Document.prototype, 'webkitCurrentFullScreenElement', function () { return fullElement; });
  getter(Document.prototype, 'fullscreenEnabled', function () { return true; });
  getter(Document.prototype, 'webkitFullscreenEnabled', function () { return true; });
  getter(Document.prototype, 'fullscreen', function () { return !!fullElement; });
  getter(Document.prototype, 'webkitIsFullScreen', function () { return !!fullElement; });
  getter(HTMLVideoElement.prototype, 'webkitSupportsFullscreen', function () { return true; });
  getter(HTMLVideoElement.prototype, 'webkitDisplayingFullscreen', function () { return fullElement === this; });


  // ---- Our own controls -----------------------------------------------------------------------
  //
  // The app's taps are synthetic events (afterglow-helper.js): pages may ignore them where they
  // check isTrusted (YouTube's Skip, its scrubber, which also wants a drag). A bar of our own over
  // the video's top edge answers them: back and forward 10 s, play/pause, a strip to tap to seek,
  // full screen, Skip when the site offers one, and the app's player for an http(s) video. It
  // shows for four seconds after a tap, and while the video is paused.

  var barUntil = 0;
  document.addEventListener('pointerdown', function () { barUntil = Date.now() + 4000; }, true);
  document.addEventListener('click', function () { barUntil = Date.now() + 4000; }, true);

  function barWanted(video) { return video.paused || Date.now() < barUntil || !!fullElement; }

  function skipButton() {
    var b = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, ' +
                                   '.ytp-ad-skip-button-container button, [class*="skip-ad"] button, button[class*="skip-ad"]');
    return b && b.offsetParent !== null ? b : null;
  }

  function playerOf(video) {
    return (video.closest && video.closest('.html5-video-player, .video-js, .plyr, .jwplayer, .mejs__container, .vjs-player')) || video;
  }

  function clock(t) {
    if (!isFinite(t)) return '--:--';
    t = Math.max(0, Math.floor(t));
    var h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  }

  function makeBar(video, mirror) {
    var bar = document.createElement('div');
    bar.dataset.afterglowVideoBar = '';
    bar.style.cssText = 'position:absolute;display:none;pointer-events:none;box-sizing:border-box;padding:6px 8px;gap:6px;' +
      'align-items:center;font:600 15px -apple-system,system-ui,sans-serif;color:#fff;margin:0;border:0;' +
      'background:linear-gradient(rgba(0,0,0,.55),rgba(0,0,0,0));';
    function swallow(e) { e.stopPropagation(); }
    function button(label, action) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText = 'pointer-events:auto;flex:none;min-width:44px;height:38px;padding:0 12px;border:0;border-radius:19px;' +
        'background:rgba(24,24,34,.85);color:#fff;font:inherit;line-height:38px;cursor:pointer;margin:0;';
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'touchstart', 'touchend'].forEach(function (n) { b.addEventListener(n, swallow); });
      b.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        barUntil = Date.now() + 4000;
        try { action(); } catch (err) { say('control failed: ' + err); }
        updateBar(video, mirror);
      });
      bar.appendChild(b);
      return b;
    }
    mirror.back = button('\u21BA 10', function () { video.currentTime = Math.max(0, video.currentTime - 10); });
    mirror.play = button('\u23EF', function () { if (video.paused) video.play(); else video.pause(); });
    mirror.fwd = button('10 \u21BB', function () {
      video.currentTime = isFinite(video.duration) ? Math.min(video.duration - 0.5, video.currentTime + 10) : video.currentTime + 10;
    });

    var strip = document.createElement('div');
    strip.style.cssText = 'pointer-events:auto;flex:1 1 auto;height:38px;position:relative;cursor:pointer;margin:0 4px;min-width:60px;';
    var track = document.createElement('div');
    track.style.cssText = 'position:absolute;left:0;right:0;top:16px;height:6px;border-radius:3px;background:rgba(255,255,255,.35);';
    var done = document.createElement('div');
    done.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:0;border-radius:3px;background:#ff2d55;';
    track.appendChild(done);
    strip.appendChild(track);
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'touchstart', 'touchend'].forEach(function (n) { strip.addEventListener(n, swallow); });
    strip.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      barUntil = Date.now() + 4000;
      var r = strip.getBoundingClientRect();
      if (r.width > 0 && isFinite(video.duration)) {
        video.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * video.duration;
        say('seek to ' + clock(video.currentTime));
      }
      updateBar(video, mirror);
    });
    bar.appendChild(strip);
    mirror.done = done;

    mirror.time = document.createElement('span');
    mirror.time.style.cssText = 'flex:none;pointer-events:none;font-variant-numeric:tabular-nums;text-shadow:0 1px 2px #000;';
    bar.appendChild(mirror.time);

    mirror.skip = button('Skip ad \u23ED', function () {
      var b = skipButton();
      if (b) b.click();
      // The site offered Skip: if its button ignores our tap, finish the ad it would have skipped.
      setTimeout(function () {
        if (skipButton() && isFinite(video.duration) && video.duration > 0) video.currentTime = video.duration;
      }, 150);
    });
    mirror.app = button('\u25B6 Afterglow', function () {
      var url = playableUrl(video);
      if (!url) return;
      try { video.pause(); } catch (e) { /* fine */ }
      say('to the app player: ' + url.split('?')[0].slice(0, 120));
      post({ event: 'videofullscreen', src: url, title: document.title || '', hint: formatHint() });
    });
    mirror.full = button('\u26F6', function () {
      if (fullElement) exitFull(); else fill(playerOf(video));
    });
    return bar;
  }

  function updateBar(video, mirror) {
    if (!mirror.bar || mirror.bar.style.display === 'none') return;
    var d = video.duration;
    mirror.done.style.width = (isFinite(d) && d > 0 ? Math.min(100, video.currentTime / d * 100) : 0) + '%';
    mirror.time.textContent = clock(video.currentTime) + ' / ' + clock(d);
    mirror.play.textContent = video.paused ? '\u25B6' : '\u23F8';
    mirror.skip.style.display = skipButton() ? '' : 'none';
    mirror.app.style.display = playableUrl(video) ? '' : 'none';
    mirror.full.textContent = fullElement ? '\u2715' : '\u26F6';
  }


  // ---- WebGL canvases -------------------------------------------------------------------------
  //
  // The snapshots leave out WebGL too (bugs.webkit.org 198107): a site whose player draws its
  // video through WebGL (VR players, 360 viewers) showed a black box. Its WebGL contexts keep
  // their drawing buffer, so each visible one is copied into a 2D canvas laid over it, about 30
  // times a second, and gets the video bar for the video the page played last. Not during an
  // immersive session, which shows the page itself.

  var glCanvases = new Set();
  var glMirrors = new Map();
  var nativeGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (/^(webgl2?|experimental-webgl)$/.test(type)) {
      var context = nativeGetContext.call(this, type, Object.assign({}, attrs || {}, { preserveDrawingBuffer: true }));
      if (context && !this.dataset.afterglowVideoMirror) glCanvases.add(this);
      return context;
    }
    return nativeGetContext.apply(this, arguments);
  };

  if (navigator.xr && navigator.xr.requestSession) {
    var nativeRequest = navigator.xr.requestSession;
    navigator.xr.requestSession = function (mode) {
      var result = nativeRequest.apply(navigator.xr, arguments);
      if (mode !== 'inline' && result && result.then) result.then(function (session) {
        inSession = true;
        glMirrors.forEach(function (m) { m.canvas.style.display = 'none'; if (m.bar) m.bar.style.display = 'none'; });
        try { session.addEventListener('end', function () { inSession = false; }); } catch (e) { inSession = false; }
      }, function () {});
      return result;
    };
  }

  var lastCopy = 0;
  function copyCanvases(now) {
    requestAnimationFrame(copyCanvases);
    if (inSession || now - lastCopy < 30) return;
    lastCopy = now;
    glCanvases.forEach(function (gl) {
      var mirror = glMirrors.get(gl);
      if (!gl.isConnected) {
        if (mirror) { [mirror.canvas, mirror.bar].forEach(function (el) { if (el && el.parentNode) el.parentNode.removeChild(el); }); glMirrors.delete(gl); }
        glCanvases.delete(gl);
        return;
      }
      if (!gl.width || !gl.height) return;
      if (!mirror) {
        var canvas = document.createElement('canvas');
        canvas.setAttribute('aria-hidden', 'true');
        canvas.dataset.afterglowVideoMirror = '';
        canvas.style.cssText = 'position:absolute;pointer-events:none;margin:0;padding:0;border:0;background:#000;display:none;';
        mirror = { canvas: canvas, context: canvas.getContext('2d'), bar: null, target: null };
        glMirrors.set(gl, mirror);
        say('copying a WebGL canvas ' + gl.width + 'x' + gl.height + ' on ' + location.host);
      }
      if (lastVideo && mirror.target !== lastVideo) {
        if (mirror.bar && mirror.bar.parentNode) mirror.bar.parentNode.removeChild(mirror.bar);
        mirror.target = lastVideo;
        mirror.bar = makeBar(lastVideo, mirror);
      }
      var width = Math.min(gl.width, MAX_WIDTH);
      var height = Math.round(width * gl.height / gl.width);
      if (mirror.canvas.width !== width || mirror.canvas.height !== height) { mirror.canvas.width = width; mirror.canvas.height = height; }
      if (!place(gl, mirror)) return;
      try { mirror.context.drawImage(gl, 0, 0, width, height); } catch (e) { /* lost context */ }
    });
  }
  requestAnimationFrame(copyCanvases);

  // ---- Video in WebGL (a page's own VR player) ------------------------------------------------
  //
  // A VR page draws its video through WebGL (texImage2D with the video). WebKit on iOS has left
  // such textures black for HLS video (bugs.webkit.org 179417), and a cross-origin video without
  // CORS can't be uploaded at all. An HLS video goes through a 2D canvas first; every first upload
  // of a video is logged with its kind, and a refused one with the reason.

  var staging = new WeakMap();
  var glLogged = new WeakSet();

  function viaCanvas(video) {
    var c = staging.get(video);
    if (!c) { c = document.createElement('canvas'); staging.set(video, c); }
    if (c.width !== video.videoWidth || c.height !== video.videoHeight) { c.width = video.videoWidth; c.height = video.videoHeight; }
    c.getContext('2d').drawImage(video, 0, 0);
    return c;
  }

  function hookUpload(proto, name) {
    if (!proto || !proto[name]) return;
    var original = proto[name];
    proto[name] = function () {
      var args = Array.prototype.slice.call(arguments);
      var last = args[args.length - 1];
      if (last instanceof HTMLVideoElement) {
        var kind = sourceKind(last);
        if (!glLogged.has(last)) {
          glLogged.add(last);
          say('WebGL video ' + kind + ' ' + last.videoWidth + 'x' + last.videoHeight + ' on ' + location.host +
              (last.crossOrigin ? ' (CORS ' + last.crossOrigin + ')' : ''));
        }
        if (kind === 'hls' && last.videoWidth) {
          try { args[args.length - 1] = viaCanvas(last); } catch (e) { say('WebGL video via canvas failed: ' + e); }
        }
      }
      try {
        return original.apply(this, args);
      } catch (e) {
        if (last instanceof HTMLVideoElement && !last.__afterglowGlError) {
          last.__afterglowGlError = true;
          say('WebGL refused the video: ' + e + ' (src ' + String(last.currentSrc).slice(0, 80) + ')');
        }
        throw e;
      }
    };
  }
  [window.WebGLRenderingContext, window.WebGL2RenderingContext].forEach(function (ctx) {
    if (!ctx) return;
    hookUpload(ctx.prototype, 'texImage2D');
    hookUpload(ctx.prototype, 'texSubImage2D');
  });

  // Already playing when the script arrives.
  eachVideo(document, function (video) { if (!video.paused && !video.ended) attach(video); }, 0);
})();
