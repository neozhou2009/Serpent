/*
 * Spine 3.5 / 3.6 / 3.7 binary (.skel) -> Spine JSON converter.
 *
 * The official spine-ts runtimes for 3.6 and 3.7 ship only SkeletonJson, so
 * binary exports from those editor versions cannot be loaded directly. This
 * reader follows the spine-libgdx SkeletonBinary layout for each version and
 * emits the equivalent JSON document, which the matching runtime then loads
 * with its own SkeletonJson (so scale, linked meshes, etc. are handled there).
 *
 * Exposes window.SpineLegacyBinary = { readHeader, toJson }.
 */
(function (root) {
  "use strict";

  var TRANSFORM = ["normal", "onlyTranslation", "noRotationOrReflection", "noScale", "noScaleOrReflection"];
  var BLEND = ["normal", "additive", "multiply", "screen"];
  var POSITION = ["fixed", "percent"];
  var SPACING = ["length", "fixed", "percent"];
  var ROTATE = ["tangent", "chain", "chainScale"];
  var ATTACHMENT = ["region", "boundingbox", "mesh", "linkedmesh", "path", "point", "clipping"];

  var utf8 = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  function Input(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }
  Input.prototype.need = function (n) {
    if (this.pos + n > this.bytes.length) throw new Error("Unexpected end of skeleton data at byte " + this.pos);
  };
  Input.prototype.byte = function () { this.need(1); return this.view.getInt8(this.pos++); };
  Input.prototype.ubyte = function () { this.need(1); return this.bytes[this.pos++]; };
  Input.prototype.bool = function () { return this.ubyte() !== 0; };
  Input.prototype.short = function () { this.need(2); var v = this.view.getInt16(this.pos, false); this.pos += 2; return v; };
  Input.prototype.int32 = function () { this.need(4); var v = this.view.getInt32(this.pos, false); this.pos += 4; return v; };
  Input.prototype.float = function () { this.need(4); var v = this.view.getFloat32(this.pos, false); this.pos += 4; return Math.fround(v); };
  Input.prototype.varint = function (optimizePositive) {
    var b = this.ubyte();
    var result = b & 0x7f;
    if (b & 0x80) {
      b = this.ubyte(); result |= (b & 0x7f) << 7;
      if (b & 0x80) {
        b = this.ubyte(); result |= (b & 0x7f) << 14;
        if (b & 0x80) {
          b = this.ubyte(); result |= (b & 0x7f) << 21;
          if (b & 0x80) { b = this.ubyte(); result |= (b & 0x7f) << 28; }
        }
      }
    }
    return optimizePositive ? result >>> 0 : ((result >>> 1) ^ -(result & 1));
  };
  Input.prototype.count = function () {
    var n = this.varint(true);
    // Guard against garbage reads turning into giant allocations.
    if (n > this.bytes.length) throw new Error("Implausible count " + n + " at byte " + this.pos);
    return n;
  };
  Input.prototype.string = function () {
    var len = this.varint(true);
    if (len === 0) return null;
    if (len === 1) return "";
    len--;
    this.need(len);
    var slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    if (utf8) return utf8.decode(slice);
    var s = "";
    for (var i = 0; i < slice.length; i++) s += String.fromCharCode(slice[i]);
    try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
  };

  function hex2(n) { return (n & 0xff).toString(16).padStart(2, "0"); }
  function rgba(n) { return hex2(n >>> 24) + hex2(n >>> 16) + hex2(n >>> 8) + hex2(n); }
  function rgb(n) { return hex2(n >>> 16) + hex2(n >>> 8) + hex2(n); }

  /** Reads hash + version from the start of a .skel (3.x layout or 4.x layout). */
  function readHeader(bytes) {
    // 3.x: string hash, string version
    try {
      var input = new Input(bytes);
      var hash = input.string();
      var version = input.string();
      if (version && /^\d+\.\d+/.test(version)) return { hash: hash, version: version, layout: "3" };
    } catch (e) { /* fall through */ }
    // 4.x: 8-byte hash, string version
    try {
      var input4 = new Input(bytes);
      input4.need(8);
      input4.pos = 8;
      var version4 = input4.string();
      if (version4 && /^\d+\.\d+/.test(version4)) return { hash: null, version: version4, layout: "4" };
    } catch (e2) { /* ignore */ }
    return null;
  }

  function parse(bytes, minor) {
    var v37 = minor >= 7;
    var v36 = minor >= 6;
    var input = new Input(bytes);
    var json = { skeleton: {}, bones: [], slots: [], ik: [], transform: [], path: [], skins: {}, events: {}, animations: {} };

    var sk = json.skeleton;
    var hash = input.string(); if (hash) sk.hash = hash;
    var version = input.string(); if (version) sk.spine = version;
    sk.width = input.float();
    sk.height = input.float();
    var nonessential = input.bool();
    if (nonessential) {
      sk.fps = input.float();
      var images = input.string(); if (images) sk.images = images;
      if (v37) { var audio = input.string(); if (audio) sk.audio = audio; }
    }

    var boneNames = [], slotNames = [], ikNames = [], transformNames = [], pathNames = [], eventNames = [], eventData = [], skinNames = [];
    var i, n, ii, nn;

    // Bones
    for (i = 0, n = input.count(); i < n; i++) {
      var bone = { name: input.string() };
      if (i > 0) bone.parent = boneNames[input.varint(true)];
      bone.rotation = input.float();
      bone.x = input.float();
      bone.y = input.float();
      bone.scaleX = input.float();
      bone.scaleY = input.float();
      bone.shearX = input.float();
      bone.shearY = input.float();
      bone.length = input.float();
      var tm = input.varint(true);
      if (TRANSFORM[tm] === undefined) throw new Error("Bad transform mode " + tm);
      bone.transform = TRANSFORM[tm];
      if (nonessential) bone.color = rgba(input.int32());
      boneNames.push(bone.name);
      json.bones.push(bone);
    }

    // Slots
    for (i = 0, n = input.count(); i < n; i++) {
      var slot = { name: input.string() };
      var boneIndex = input.varint(true);
      if (boneNames[boneIndex] === undefined) throw new Error("Bad slot bone index " + boneIndex);
      slot.bone = boneNames[boneIndex];
      slot.color = rgba(input.int32());
      if (v36) {
        var dark = input.int32();
        if (dark !== -1) slot.dark = rgb(dark);
      }
      var att = input.string(); if (att != null) slot.attachment = att;
      var blend = input.varint(true);
      if (BLEND[blend] === undefined) throw new Error("Bad blend mode " + blend);
      slot.blend = BLEND[blend];
      slotNames.push(slot.name);
      json.slots.push(slot);
    }

    function boneList() {
      var list = [];
      for (var k = 0, c = input.count(); k < c; k++) list.push(boneNames[input.varint(true)]);
      return list;
    }

    // IK constraints
    for (i = 0, n = input.count(); i < n; i++) {
      var ik = { name: input.string(), order: input.varint(true) };
      ik.bones = boneList();
      ik.target = boneNames[input.varint(true)];
      ik.mix = input.float();
      ik.bendPositive = input.byte() > 0;
      if (v37) { ik.compress = input.bool(); ik.stretch = input.bool(); ik.uniform = input.bool(); }
      ikNames.push(ik.name);
      json.ik.push(ik);
    }

    // Transform constraints
    for (i = 0, n = input.count(); i < n; i++) {
      var tc = { name: input.string(), order: input.varint(true) };
      tc.bones = boneList();
      tc.target = boneNames[input.varint(true)];
      if (v36) { tc.local = input.bool(); tc.relative = input.bool(); }
      tc.rotation = input.float();
      tc.x = input.float();
      tc.y = input.float();
      tc.scaleX = input.float();
      tc.scaleY = input.float();
      tc.shearY = input.float();
      tc.rotateMix = input.float();
      tc.translateMix = input.float();
      tc.scaleMix = input.float();
      tc.shearMix = input.float();
      transformNames.push(tc.name);
      json.transform.push(tc);
    }

    // Path constraints
    for (i = 0, n = input.count(); i < n; i++) {
      var pc = { name: input.string(), order: input.varint(true) };
      pc.bones = boneList();
      pc.target = slotNames[input.varint(true)];
      pc.positionMode = POSITION[input.varint(true)];
      pc.spacingMode = SPACING[input.varint(true)];
      pc.rotateMode = ROTATE[input.varint(true)];
      if (!pc.positionMode || !pc.spacingMode || !pc.rotateMode) throw new Error("Bad path constraint modes");
      pc.rotation = input.float();
      pc.position = input.float();
      pc.spacing = input.float();
      pc.rotateMix = input.float();
      pc.translateMix = input.float();
      pathNames.push(pc.name);
      json.path.push(pc);
    }

    function floats(count) {
      var arr = new Array(count);
      for (var k = 0; k < count; k++) arr[k] = input.float();
      return arr;
    }
    function shorts() {
      var c = input.count();
      var arr = new Array(c);
      for (var k = 0; k < c; k++) arr[k] = input.short();
      return arr;
    }
    // Returns flat vertices in the JSON layout (weighted: [boneCount, bone, x, y, w, ...]).
    function vertices(vertexCount) {
      if (!input.bool()) return floats(vertexCount << 1);
      var out = [];
      for (var k = 0; k < vertexCount; k++) {
        var bc = input.varint(true);
        out.push(bc);
        for (var b = 0; b < bc; b++) {
          out.push(input.varint(true), input.float(), input.float(), input.float());
        }
      }
      return out;
    }

    function readAttachment(key) {
      var name = input.string();
      var a = {};
      if (name != null && name !== key) a.name = name;
      var typeIndex = input.byte();
      var type = ATTACHMENT[typeIndex];
      if (!type || (!v36 && type === "clipping")) throw new Error("Bad attachment type " + typeIndex);
      a.type = type;
      var path, vc;
      switch (type) {
        case "region":
          path = input.string(); if (path != null) a.path = path;
          a.rotation = input.float();
          a.x = input.float();
          a.y = input.float();
          a.scaleX = input.float();
          a.scaleY = input.float();
          a.width = input.float();
          a.height = input.float();
          a.color = rgba(input.int32());
          break;
        case "boundingbox":
          vc = input.varint(true);
          a.vertexCount = vc;
          a.vertices = vertices(vc);
          if (nonessential) a.color = rgba(input.int32());
          break;
        case "mesh":
          path = input.string(); if (path != null) a.path = path;
          a.color = rgba(input.int32());
          vc = input.varint(true);
          a.uvs = floats(vc << 1);
          a.triangles = shorts();
          a.vertices = vertices(vc);
          a.hull = input.varint(true);
          if (nonessential) {
            a.edges = shorts();
            a.width = input.float();
            a.height = input.float();
          }
          break;
        case "linkedmesh":
          path = input.string(); if (path != null) a.path = path;
          a.color = rgba(input.int32());
          var skinName = input.string(); if (skinName != null) a.skin = skinName;
          a.parent = input.string();
          a.deform = input.bool();
          if (nonessential) { a.width = input.float(); a.height = input.float(); }
          break;
        case "path":
          a.closed = input.bool();
          a.constantSpeed = input.bool();
          vc = input.varint(true);
          a.vertexCount = vc;
          a.vertices = vertices(vc);
          a.lengths = floats((vc / 3) | 0);
          if (nonessential) a.color = rgba(input.int32());
          break;
        case "point":
          a.rotation = input.float();
          a.x = input.float();
          a.y = input.float();
          if (nonessential) a.color = rgba(input.int32());
          break;
        case "clipping":
          a.end = slotNames[input.varint(true)];
          vc = input.varint(true);
          a.vertexCount = vc;
          a.vertices = vertices(vc);
          if (nonessential) a.color = rgba(input.int32());
          break;
      }
      return a;
    }

    function readSkin(skinName) {
      var slotCount = input.count();
      if (slotCount === 0) return false;
      var skin = {};
      for (var s = 0; s < slotCount; s++) {
        var slotIndex = input.varint(true);
        var sn = slotNames[slotIndex];
        if (sn === undefined) throw new Error("Bad skin slot index " + slotIndex);
        var entries = skin[sn] || (skin[sn] = {});
        for (var e = 0, ec = input.count(); e < ec; e++) {
          var key = input.string();
          entries[key] = readAttachment(key);
        }
      }
      json.skins[skinName] = skin;
      skinNames.push(skinName);
      return true;
    }

    readSkin("default");
    for (i = 0, n = input.count(); i < n; i++) readSkin(input.string());

    // Events
    for (i = 0, n = input.count(); i < n; i++) {
      var evName = input.string();
      var ev = { int: input.varint(false), float: input.float() };
      var str = input.string(); if (str != null) ev.string = str;
      if (v37) {
        var audioPath = input.string();
        if (audioPath != null) { ev.audio = audioPath; ev.volume = input.float(); ev.balance = input.float(); }
      }
      eventNames.push(evName);
      eventData.push(ev);
      json.events[evName] = ev;
    }

    function curve(frame, index, frameCount) {
      if (index >= frameCount - 1) return;
      var c = input.byte();
      if (c === 1) frame.curve = "stepped";
      else if (c === 2) frame.curve = [input.float(), input.float(), input.float(), input.float()];
      else if (c !== 0) throw new Error("Bad curve type " + c);
    }

    // Animations
    for (i = 0, n = input.count(); i < n; i++) {
      var animName = input.string();
      var anim = {};
      var k, f, fc, type, frames, fr, idx, tl;

      // Slot timelines
      var slotCount2 = input.count();
      if (slotCount2) anim.slots = {};
      for (k = 0; k < slotCount2; k++) {
        var sName = slotNames[input.varint(true)];
        if (sName === undefined) throw new Error("Bad animation slot index");
        tl = anim.slots[sName] || (anim.slots[sName] = {});
        for (ii = 0, nn = input.count(); ii < nn; ii++) {
          type = input.byte();
          fc = input.count();
          frames = [];
          for (f = 0; f < fc; f++) {
            if (type === 0) {
              fr = { time: input.float() };
              fr.name = input.string();
            } else if (type === 1) {
              fr = { time: input.float(), color: rgba(input.int32()) };
              curve(fr, f, fc);
            } else if (type === 2 && v36) {
              fr = { time: input.float(), light: rgba(input.int32()), dark: rgb(input.int32()) };
              curve(fr, f, fc);
            } else throw new Error("Bad slot timeline type " + type);
            frames.push(fr);
          }
          tl[type === 0 ? "attachment" : type === 1 ? "color" : "twoColor"] = frames;
        }
      }

      // Bone timelines
      var boneCount = input.count();
      if (boneCount) anim.bones = {};
      for (k = 0; k < boneCount; k++) {
        var bName = boneNames[input.varint(true)];
        if (bName === undefined) throw new Error("Bad animation bone index");
        tl = anim.bones[bName] || (anim.bones[bName] = {});
        for (ii = 0, nn = input.count(); ii < nn; ii++) {
          type = input.byte();
          fc = input.count();
          frames = [];
          for (f = 0; f < fc; f++) {
            if (type === 0) fr = { time: input.float(), angle: input.float() };
            else if (type >= 1 && type <= 3) fr = { time: input.float(), x: input.float(), y: input.float() };
            else throw new Error("Bad bone timeline type " + type);
            curve(fr, f, fc);
            frames.push(fr);
          }
          tl[["rotate", "translate", "scale", "shear"][type]] = frames;
        }
      }

      // IK timelines
      var ikCount = input.count();
      if (ikCount) anim.ik = {};
      for (k = 0; k < ikCount; k++) {
        idx = input.varint(true);
        fc = input.count();
        frames = [];
        for (f = 0; f < fc; f++) {
          fr = { time: input.float(), mix: input.float(), bendPositive: input.byte() > 0 };
          if (v37) { fr.compress = input.bool(); fr.stretch = input.bool(); }
          curve(fr, f, fc);
          frames.push(fr);
        }
        if (ikNames[idx] === undefined) throw new Error("Bad IK timeline index");
        anim.ik[ikNames[idx]] = frames;
      }

      // Transform timelines
      var tcCount = input.count();
      if (tcCount) anim.transform = {};
      for (k = 0; k < tcCount; k++) {
        idx = input.varint(true);
        fc = input.count();
        frames = [];
        for (f = 0; f < fc; f++) {
          fr = { time: input.float(), rotateMix: input.float(), translateMix: input.float(), scaleMix: input.float(), shearMix: input.float() };
          curve(fr, f, fc);
          frames.push(fr);
        }
        if (transformNames[idx] === undefined) throw new Error("Bad transform timeline index");
        anim.transform[transformNames[idx]] = frames;
      }

      // Path timelines
      var pcCount = input.count();
      if (pcCount) anim.paths = {};
      for (k = 0; k < pcCount; k++) {
        idx = input.varint(true);
        if (pathNames[idx] === undefined) throw new Error("Bad path timeline index");
        tl = anim.paths[pathNames[idx]] = {};
        for (ii = 0, nn = input.count(); ii < nn; ii++) {
          type = input.byte();
          fc = input.count();
          frames = [];
          for (f = 0; f < fc; f++) {
            if (type === 0) fr = { time: input.float(), position: input.float() };
            else if (type === 1) fr = { time: input.float(), spacing: input.float() };
            else if (type === 2) fr = { time: input.float(), rotateMix: input.float(), translateMix: input.float() };
            else throw new Error("Bad path timeline type " + type);
            curve(fr, f, fc);
            frames.push(fr);
          }
          tl[["position", "spacing", "mix"][type]] = frames;
        }
      }

      // Deform timelines
      var deformCount = input.count();
      if (deformCount) anim.deform = {};
      for (k = 0; k < deformCount; k++) {
        var skName = skinNames[input.varint(true)];
        if (skName === undefined) throw new Error("Bad deform skin index");
        var skMap = anim.deform[skName] || (anim.deform[skName] = {});
        for (ii = 0, nn = input.count(); ii < nn; ii++) {
          var dsName = slotNames[input.varint(true)];
          if (dsName === undefined) throw new Error("Bad deform slot index");
          var dsMap = skMap[dsName] || (skMap[dsName] = {});
          for (var iii = 0, nnn = input.count(); iii < nnn; iii++) {
            var attName = input.string();
            fc = input.count();
            frames = [];
            for (f = 0; f < fc; f++) {
              fr = { time: input.float() };
              var end = input.varint(true);
              if (end !== 0) {
                var start = input.varint(true);
                if (start) fr.offset = start;
                fr.vertices = floats(end);
              }
              curve(fr, f, fc);
              frames.push(fr);
            }
            dsMap[attName] = frames;
          }
        }
      }

      // Draw order
      var doCount = input.count();
      if (doCount) {
        anim.drawOrder = [];
        for (k = 0; k < doCount; k++) {
          fr = { time: input.float() };
          var oc = input.count();
          if (oc) {
            fr.offsets = [];
            for (ii = 0; ii < oc; ii++) {
              var oSlot = slotNames[input.varint(true)];
              if (oSlot === undefined) throw new Error("Bad draw order slot index");
              fr.offsets.push({ slot: oSlot, offset: input.varint(true) });
            }
          }
          anim.drawOrder.push(fr);
        }
      }

      // Events
      var evCount = input.count();
      if (evCount) {
        anim.events = [];
        for (k = 0; k < evCount; k++) {
          fr = { time: input.float() };
          idx = input.varint(true);
          if (eventNames[idx] === undefined) throw new Error("Bad event index");
          fr.name = eventNames[idx];
          fr.int = input.varint(false);
          fr.float = input.float();
          if (input.bool()) { var es = input.string(); if (es != null) fr.string = es; }
          if (v37 && eventData[idx].audio != null) { fr.volume = input.float(); fr.balance = input.float(); }
          anim.events.push(fr);
        }
      }

      json.animations[animName] = anim;
    }

    return { json: json, consumed: input.pos, total: bytes.length };
  }

  /**
   * Converts a 3.5–3.7 .skel to a JSON object. Tries the dialect named by the
   * header first, then neighbours, and keeps the first that parses to the
   * exact end of the data.
   */
  function toJson(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    var header = readHeader(bytes);
    if (!header || header.layout !== "3") throw new Error("Not a Spine 3.x binary skeleton");
    var m = /^3\.(\d+)/.exec(header.version);
    if (!m) throw new Error("Unsupported Spine version " + header.version);
    var minor = parseInt(m[1], 10);
    var order = [minor];
    [6, 7, 5].forEach(function (x) { if (order.indexOf(x) < 0) order.push(x); });
    var firstError = null;
    for (var i = 0; i < order.length; i++) {
      try {
        var r = parse(bytes, order[i]);
        if (r.consumed === r.total) { r.dialect = "3." + order[i]; r.version = header.version; return r; }
        if (!firstError) firstError = new Error("Parsed as 3." + order[i] + " but " + (r.total - r.consumed) + " bytes were left over");
      } catch (e) {
        if (!firstError) firstError = e;
      }
    }
    throw firstError || new Error("Could not parse skeleton");
  }

  root.SpineLegacyBinary = { readHeader: readHeader, toJson: toJson };
})(typeof window !== "undefined" ? window : globalThis);
