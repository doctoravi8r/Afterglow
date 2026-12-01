// Video mirror, injected at document end into every frame.
//
// The browser window in the scene is a picture of the page taken with WKWebView.takeSnapshot
// (WebTab.swift). WebKit leaves hardware-decoded video out of those pictures, so a playing
// video showed as a black box under its controls (YouTube, 2026-12-01). Canvases are in the
// pictures, so each playing video is copied into a canvas laid over it, one frame per decoded
// frame. The canvas takes no input: taps and the page's controls still reach the page.
// Drawing a cross-origin video into a canvas only taints it; nothing here reads its pixels.

(function () {
  'use strict';
  if (window.__afterglowVideoMirror) return;
  window.__afterglowVideoMirror = true;

  var MAX_WIDTH = 1920;          // pixels; a mirror wider than the panel's picture is wasted work
  var mirrors = new Map();       // video -> { canvas, context, frameHandle, timerHandle }

  function place(video, mirror) {
    var parent = video.parentNode;
    if (!parent || !(parent instanceof Element)) return;
    if (mirror.canvas.parentNode !== parent || mirror.canvas.previousSibling !== video)
      parent.insertBefore(mirror.canvas, video.nextSibling);
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';

    var parentRect = parent.getBoundingClientRect();
    var rect = video.getBoundingClientRect();
    var style = mirror.canvas.style;
    style.left = (rect.left - parentRect.left + parent.scrollLeft - parent.clientLeft) + 'px';
    style.top = (rect.top - parentRect.top + parent.scrollTop - parent.clientTop) + 'px';
    style.width = rect.width + 'px';
    style.height = rect.height + 'px';
    style.zIndex = getComputedStyle(video).zIndex;
    style.objectFit = getComputedStyle(video).objectFit || 'contain';
    style.display = rect.width > 0 && rect.height > 0 ? 'block' : 'none';
  }

  function draw(video, mirror) {
    if (!video.videoWidth || !video.videoHeight) return;
    var width = Math.min(video.videoWidth, MAX_WIDTH);
    var height = Math.round(width * video.videoHeight / video.videoWidth);
    if (mirror.canvas.width !== width || mirror.canvas.height !== height) {
      mirror.canvas.width = width;
      mirror.canvas.height = height;
    }
    place(video, mirror);
    try { mirror.context.drawImage(video, 0, 0, width, height); } catch (e) { /* not ready yet */ }
  }

  function schedule(video, mirror) {
    if (video.paused || video.ended || !mirrors.has(video)) return;
    if (video.requestVideoFrameCallback) {
      mirror.frameHandle = video.requestVideoFrameCallback(function () {
        draw(video, mirror);
        schedule(video, mirror);
      });
    } else {
      mirror.timerHandle = setTimeout(function () {
        draw(video, mirror);
        schedule(video, mirror);
      }, 33);
    }
  }

  function attach(video) {
    var mirror = mirrors.get(video);
    if (!mirror) {
      var canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.dataset.afterglowVideoMirror = '';
      canvas.style.cssText = 'position:absolute;pointer-events:none;margin:0;padding:0;border:0;background:#000;';
      mirror = { canvas: canvas, context: canvas.getContext('2d'), frameHandle: 0, timerHandle: 0 };
      mirrors.set(video, mirror);
    }
    draw(video, mirror);
    schedule(video, mirror);
  }

  // Paused: keep the last frame showing, since a paused video is still missing from the picture.
  function stop(video) {
    var mirror = mirrors.get(video);
    if (!mirror) return;
    if (mirror.frameHandle && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(mirror.frameHandle);
    if (mirror.timerHandle) clearTimeout(mirror.timerHandle);
    mirror.frameHandle = mirror.timerHandle = 0;
    draw(video, mirror);
  }

  function detach(video) {
    var mirror = mirrors.get(video);
    if (!mirror) return;
    stop(video);
    if (mirror.canvas.parentNode) mirror.canvas.parentNode.removeChild(mirror.canvas);
    mirrors.delete(video);
  }

  document.addEventListener('playing', function (e) {
    if (e.target instanceof HTMLVideoElement) attach(e.target);
  }, true);
  document.addEventListener('pause', function (e) {
    if (e.target instanceof HTMLVideoElement) stop(e.target);
  }, true);
  document.addEventListener('seeked', function (e) {
    var mirror = mirrors.get(e.target);
    if (mirror) draw(e.target, mirror);
  }, true);
  document.addEventListener('emptied', function (e) {
    if (e.target instanceof HTMLVideoElement) detach(e.target);
  }, true);

  // Layout changes (rotation, the player resizing, scrolling inside a container) move the video.
  function replaceAll() {
    mirrors.forEach(function (mirror, video) {
      if (!video.isConnected) { detach(video); return; }
      place(video, mirror);
    });
  }
  window.addEventListener('resize', replaceAll);
  document.addEventListener('scroll', replaceAll, true);
  setInterval(replaceAll, 1000);

  // A video already playing when the script arrives.
  Array.prototype.forEach.call(document.querySelectorAll('video'), function (video) {
    if (!video.paused && !video.ended) attach(video);
  });
})();
