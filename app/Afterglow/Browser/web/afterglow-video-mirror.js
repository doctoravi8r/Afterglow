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
  var mirrors = new Map();        // video -> mirror
  var logged = new WeakSet();

  function post(body) {
    try { window.webkit.messageHandlers.afterglow.postMessage(body); } catch (e) { /* no app */ }
  }
  function say(text) { try { console.log('[Afterglow] ' + text); } catch (e) { /* no console */ } }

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
    if (!visible) return;
    if (videoStyle.position === 'fixed') {
      style.position = 'fixed';
      style.left = rect.left + 'px';
      style.top = rect.top + 'px';
    } else {
      style.position = 'absolute';
      var origin = containingOrigin(mirror.canvas);
      style.left = (rect.left - origin.left) + 'px';
      style.top = (rect.top - origin.top) + 'px';
    }
    style.width = rect.width + 'px';
    style.height = rect.height + 'px';
    style.zIndex = videoStyle.zIndex;
    style.objectFit = videoStyle.objectFit || 'contain';
    style.borderRadius = videoStyle.borderRadius;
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
    place(video, mirror);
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
                 lastDraw: 0, frames: 0, failed: false, noFrameCallbacks: false };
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
    mirrors.delete(video);
  }

  // Media events don't bubble and don't leave shadow trees: listen in the capture phase, hook
  // play(), and look again every half second for anything that started another way.
  ['playing', 'play'].forEach(function (name) {
    document.addEventListener(name, function (e) { if (e.target instanceof HTMLVideoElement) attach(e.target); }, true);
  });
  document.addEventListener('pause', function (e) { if (e.target instanceof HTMLVideoElement) stop(e.target); }, true);
  document.addEventListener('seeked', function (e) { var m = mirrors.get(e.target); if (m) draw(e.target, m); }, true);
  document.addEventListener('emptied', function (e) { if (e.target instanceof HTMLVideoElement) detach(e.target); }, true);
  var nativePlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    var result = nativePlay.apply(this, arguments);
    var video = this;
    if (video instanceof HTMLVideoElement) {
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
    saved = { style: element.getAttribute('style'), html: document.documentElement.style.overflow, inner: null, innerStyle: null };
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
    if (window !== window.top) try { window.parent.postMessage({ __afterglowFill: true }, '*'); } catch (e) { /* detached */ }
  }

  function unfill() {
    if (!fullElement) return;
    var element = fullElement;
    if (saved.style === null) element.removeAttribute('style'); else element.setAttribute('style', saved.style);
    if (saved.inner) {
      if (saved.innerStyle === null) saved.inner.removeAttribute('style'); else saved.inner.setAttribute('style', saved.innerStyle);
    }
    document.documentElement.style.overflow = saved.html;
    fullElement = null;
    saved = null;
    fireChange(element);
    if (window !== window.top) try { window.parent.postMessage({ __afterglowFill: false }, '*'); } catch (e) { /* detached */ }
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
      post({ event: 'videofullscreen', src: video.currentSrc || video.src, title: document.title || '' });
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

  // Already playing when the script arrives.
  eachVideo(document, function (video) { if (!video.paused && !video.ended) attach(video); }, 0);
})();
