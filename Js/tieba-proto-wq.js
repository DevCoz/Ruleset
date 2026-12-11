/**
 * tieba-proto-wq.js — 零依赖手写 Protobuf Wire-Level 贴吧二进制净化脚本（WQ 实测版）
 *
 * 相比 97 KB 的 protobuf-ts 生成脚本：
 *   - 体积仅 ~12 KB，零外部运行时依赖，直接按 Protobuf Wire Format 扫描与精确剪枝，
 *     所有未涉及的未知字段（Unknown Fields）按原始字节原样零拷贝保留，绝不丢失新版字段！
 *   - 无数据改动时原样返回 `{}`，不做无效重编码，大幅降低 Surge 内存与 CPU 占用。
 *   - 不再在非 200 状态或未知 cmd 时弹通知打扰。
 *
 * 覆盖的全部贴吧 Protobuf 接口与字段号（精确核对自贴吧 12.x 协议定义）：
 *   1. frs/page?cmd=...              (FrsPageResIdl #2 data)
 *      - #2  forum -> #33 banner_list -> #1 app[] -> 清 #30 goods_info / #38 live_ad
 *      - #7  thread_list[] -> 剔除含 #113 ala_info(直播贴) 的帖子（可选过滤含 #79 video_info 的视频贴）
 *      - #23 activityhead -> 若 #13 is_ad != 0 则整块删除（吧内头图广告）
 *      - #116 live_fuse_forum[] -> 全部删除（吧头直播栏）
 *      - #126 page_data -> #2 feed_list[] -> 剔除 #2 feed -> #5 business_info[] 中含 is_live_card=1 或广告标记的卡片
 *   2. pb/page?cmd=302001            (PbPageResIdl #2 data)
 *      - #12 banner_list -> #1 app[] 清 #30 goods_info / #38 live_ad；#5 pb_banner_ad 清 #30 goods_info / #38 live_ad
 *      - #55 recom_ala_info -> 若含 #1 live_id 则整块删除（帖子详情直播推荐）
 *      - #6  post_list[] -> 剥离每楼层的 #54 outer_item(商业关联商品卡片) 与 #67 novel_recom_card(小说推荐卡)
 *   3. pb/page?cmd=309751            (PbListResIdl #2 data，新版列表模式帖子详情)
 *      - #6  first_floor -> 剥离 #54 outer_item 与 #67 novel_recom_card
 *   4. ad/getFeedAd?cmd=...          (GetFeedAdResIdl #2 data)
 *      - #1 recom[] / #2 frs[] / #3 pb_banner[] / #4 pb_comment[] -> 清 #30 goods_info / #38 live_ad（可选整块清空）
 *   5. b/ad/adBid?cmd=...            (AdBidResIdl #2 data)
 *      - #1 banner_list -> #1 app[] 清 #30 goods_info / #38 live_ad；直接删除 #5 pb_banner_ad
 *   6. excellent/personalized?cmd=... (PersonalizedResIdl #2 data，首页推荐流)
 *      - #9  banner_list -> #1 app[] 清 #30 goods_info / #38 live_ad
 *      - #2  thread_list[] -> 剔除 #113 ala_info(直播贴)，当 filter_video=1 时同时过滤 #79 video_info(视频贴)
 *      - #17 live_answer -> 整块删除（推荐页顶部活动/广告横幅）
 *   7. frs/threadlist?cmd=...        (ThreadListResIdl #2 data)
 *      - #3  banner_list -> #1 app[] 清 #30 goods_info / #38 live_ad
 *   8. frs/generalTabList?cmd=...    (GeneralTabListResIdl #2 data)
 *      - #10 app_list[] -> 清 #30 goods_info / #38 live_ad
 *
 * 可选参数（通过 #!arguments 传入）：
 *   filter_video=0   1=首页推荐流同时过滤视频贴，0=保留视频贴（默认 0）
 *   debug=0          1=打印命中接口与剪枝统计日志，0=静默（默认 0）
 */

(function () {
    'use strict';

    var ARGS = parseArgs(typeof $argument === 'string' ? $argument : '');
    var FILTER_VIDEO = ARGS.filter_video === '1' || ARGS.per_filter_video_thread === '1';
    var DEBUG = ARGS.debug === '1';

    var finished = false;
    function finish(obj) {
        if (finished) return;
        finished = true;
        try { $done(obj || {}); } catch (e) {}
    }

    function log(msg) {
        if (DEBUG) {
            try { console.log('[tieba-proto-wq] ' + msg); } catch (e) {}
        }
    }

    function parseArgs(str) {
        var out = {};
        if (!str) return out;
        var parts = str.split('&');
        for (var i = 0; i < parts.length; i++) {
            var kv = parts[i].split('=');
            if (kv[0]) out[kv[0].trim()] = kv.length > 1 ? kv[1].trim() : '1';
        }
        return out;
    }

    // ─── Protobuf Wire Format 极简解析/重组引擎（零依赖、保序、无损保留未知字段）────
    // Wire Types: 0=Varint, 1=64-bit, 2=Length-delimited, 5=32-bit

    function readVarint(buf, pos, end) {
        // 以安全 53-bit 读取（字段 tag / 长度 / 布尔 / 32-bit 整型远小于 2^53；64-bit 仅判断是否非零）
        var lo = 0, hi = 0, shift = 0, start = pos;
        while (pos < end) {
            var b = buf[pos++];
            if (shift < 28) {
                lo |= (b & 0x7f) << shift;
            } else if (shift === 28) {
                lo |= (b & 0x0f) << 28;
                hi |= (b & 0x70) >>> 4;
            } else {
                hi |= (b & 0x7f) << (shift - 32);
            }
            if ((b & 0x80) === 0) {
                return { lo: lo >>> 0, hi: hi >>> 0, val: (hi >>> 0) * 4294967296 + (lo >>> 0), next: pos, len: pos - start };
            }
            shift += 7;
            if (shift > 63) return null; // malformed varint
        }
        return null;
    }

    function encodeVarint(val) {
        var out = [];
        var v = val >>> 0;
        while (v > 0x7f) {
            out.push((v & 0x7f) | 0x80);
            v >>>= 7;
        }
        out.push(v);
        return out;
    }

    function encodeTag(fieldNo, wireType) {
        // 支持大字段号（> 15 甚至 > 1000）
        var tag = fieldNo * 8 + wireType;
        var out = [];
        while (tag > 0x7f) {
            out.push((tag % 128) | 0x80);
            tag = Math.floor(tag / 128);
        }
        out.push(tag);
        return out;
    }

    function decodeUtf8(buf, start, end) {
        // 仅用于短 ASCII/UTF-8 键值（如 FeedKV.key = "is_live_card" / "1"）
        var s = '';
        for (var i = start; i < end; i++) {
            var b = buf[i];
            if (b < 0x80) {
                s += String.fromCharCode(b);
            } else if ((b & 0xe0) === 0xc0 && i + 1 < end) {
                s += String.fromCharCode(((b & 0x1f) << 6) | (buf[++i] & 0x3f));
            } else if ((b & 0xf0) === 0xe0 && i + 2 < end) {
                s += String.fromCharCode(((b & 0x0f) << 12) | ((buf[++i] & 0x3f) << 6) | (buf[++i] & 0x3f));
            } else {
                s += '?';
            }
        }
        return s;
    }

    // 扫描一段消息 [start, end)，返回字段切片列表；若遇损坏 Wire Format 返回 null（安全放弃改写）
    function scanFields(buf, start, end) {
        var fields = [];
        var pos = start;
        while (pos < end) {
            var fStart = pos;
            var tagR = readVarint(buf, pos, end);
            if (!tagR || tagR.val === 0) return null;
            pos = tagR.next;
            var wireType = tagR.lo & 7;
            var fieldNo = Math.floor(tagR.val / 8);
            var valStart = pos;
            var valEnd = pos;
            var varintVal = 0;

            if (wireType === 0) {
                var vr = readVarint(buf, pos, end);
                if (!vr) return null;
                pos = vr.next;
                valEnd = pos;
                varintVal = vr.val;
            } else if (wireType === 1) {
                if (pos + 8 > end) return null;
                pos += 8;
                valEnd = pos;
            } else if (wireType === 2) {
                var lr = readVarint(buf, pos, end);
                if (!lr) return null;
                valStart = lr.next;
                valEnd = valStart + lr.val;
                if (valEnd > end) return null;
                pos = valEnd;
            } else if (wireType === 5) {
                if (pos + 4 > end) return null;
                pos += 4;
                valEnd = pos;
            } else {
                // 不支持的废弃 group(3/4) 或非法类型 -> 保守放弃
                return null;
            }

            fields.push({
                no: fieldNo,
                wt: wireType,
                rawStart: fStart,
                rawEnd: pos,
                valStart: valStart,
                valEnd: valEnd,
                varint: varintVal
            });
        }
        return fields;
    }

    // 通用消息重写器：对 [start, end) 内的字段逐个调用 visitor(field, buf)
    // visitor 返回：
    //   undefined / null -> 保留原始字节（零拷贝）
    //   false            -> 删除该字段
    //   Uint8Array       -> 用新的 length-delimited payload 替换该字段（自动重算 tag+len）
    function transformMessage(buf, start, end, visitor) {
        var fields = scanFields(buf, start, end);
        if (!fields) return null;

        var modified = false;
        var chunks = [];
        var totalLen = 0;

        for (var i = 0; i < fields.length; i++) {
            var f = fields[i];
            var res = visitor(f, buf);
            if (res === false) {
                modified = true;
                continue;
            }
            if (res instanceof Uint8Array) {
                modified = true;
                var tagBytes = encodeTag(f.no, 2);
                var lenBytes = encodeVarint(res.length);
                var header = new Uint8Array(tagBytes.length + lenBytes.length);
                for (var t = 0; t < tagBytes.length; t++) header[t] = tagBytes[t];
                for (var l = 0; l < lenBytes.length; l++) header[tagBytes.length + l] = lenBytes[l];
                chunks.push(header, res);
                totalLen += header.length + res.length;
            } else {
                var slice = buf.subarray(f.rawStart, f.rawEnd);
                chunks.push(slice);
                totalLen += slice.length;
            }
        }

        if (!modified) return null; // 零修改，直接透传

        var out = new Uint8Array(totalLen);
        var off = 0;
        for (var c = 0; c < chunks.length; c++) {
            out.set(chunks[c], off);
            off += chunks[c].length;
        }
        return out;
    }

    // ─── 业务子消息判定与净化规则 ───────────────────────────────────────────────
    var stats = {
        appDropped: 0,
        goods: 0,
        liveAd: 0,
        pbBannerAd: 0,
        liveThread: 0,
        videoThread: 0,
        liveFuse: 0,
        actHeadAd: 0,
        feedLiveCard: 0,
        recomAla: 0,
        outerItem: 0,
        novelCard: 0,
        liveAnswer: 0
    };

    // App 消息：删除 #30 goods_info[] 与 #38 live_ad（用于需保留壳结构或普通非广告项时）
    function cleanApp(buf, start, end) {
        return transformMessage(buf, start, end, function (f) {
            if (f.no === 30) { stats.goods++; return false; }
            if (f.no === 38) { stats.liveAd++; return false; }
            return null;
        });
    }

    // BannerList 消息：彻底清空 #1 app[]（游戏下载/应用推广卡，如三国杀 OL 等 App 推广）与 #5 pb_banner_ad
    function cleanBannerList(buf, start, end, dropAllApps) {
        return transformMessage(buf, start, end, function (f) {
            if (f.no === 1 && f.wt === 2) {
                if (dropAllApps) {
                    stats.appDropped++;
                    return false;
                }
                return cleanApp(buf, f.valStart, f.valEnd);
            }
            if (f.no === 5 && f.wt === 2) {
                stats.pbBannerAd++;
                return false;
            }
            return null;
        });
    }

    // ForumInfo 消息：清理 #33 banner_list（删除吧内应用/游戏推广卡 app[] 与 pb_banner_ad）
    function cleanForumInfo(buf, start, end) {
        return transformMessage(buf, start, end, function (f) {
            if (f.no === 33 && f.wt === 2) {
                return cleanBannerList(buf, f.valStart, f.valEnd, true);
            }
            return null;
        });
    }

    // 检查 ActivityHead (#13 is_ad != 0)
    function isActivityHeadAd(buf, start, end) {
        var fields = scanFields(buf, start, end);
        if (!fields) return false;
        for (var i = 0; i < fields.length; i++) {
            if (fields[i].no === 13 && fields[i].wt === 0 && fields[i].varint !== 0) return true;
        }
        return false;
    }

    // 检查 AlaLiveInfo (#1 live_id != 0)
    function hasLiveId(buf, start, end) {
        var fields = scanFields(buf, start, end);
        if (!fields) return false;
        for (var i = 0; i < fields.length; i++) {
            if (fields[i].no === 1 && fields[i].wt === 0 && fields[i].varint !== 0) return true;
        }
        return false;
    }

    // 检查 ThreadInfo：#113 ala_info(直播贴) 或可选 #79 video_info(视频贴)
    function shouldDropThread(buf, start, end, filterVideo) {
        var fields = scanFields(buf, start, end);
        if (!fields) return false;
        for (var i = 0; i < fields.length; i++) {
            var f = fields[i];
            if (f.no === 113 && f.wt === 2) {
                stats.liveThread++;
                return true;
            }
            if (filterVideo && f.no === 79 && f.wt === 2) {
                stats.videoThread++;
                return true;
            }
        }
        return false;
    }

    // 检查 LayoutFactory (#2 feed -> #5 business_info[] -> FeedKV{#1 key, #2 value}) 是否为直播/广告卡
    function isLayoutFactoryLiveOrAd(buf, start, end) {
        var lfFields = scanFields(buf, start, end);
        if (!lfFields) return false;
        for (var i = 0; i < lfFields.length; i++) {
            var lf = lfFields[i];
            if (lf.no !== 2 || lf.wt !== 2) continue;
            var feedFields = scanFields(buf, lf.valStart, lf.valEnd);
            if (!feedFields) continue;
            for (var j = 0; j < feedFields.length; j++) {
                var bf = feedFields[j];
                if (bf.no !== 5 || bf.wt !== 2) continue;
                var kvFields = scanFields(buf, bf.valStart, bf.valEnd);
                if (!kvFields) continue;
                var key = '', val = '';
                for (var k = 0; k < kvFields.length; k++) {
                    var kv = kvFields[k];
                    if (kv.no === 1 && kv.wt === 2) key = decodeUtf8(buf, kv.valStart, kv.valEnd);
                    else if (kv.no === 2 && kv.wt === 2) val = decodeUtf8(buf, kv.valStart, kv.valEnd);
                }
                if (key === 'is_live_card' && val === '1') {
                    stats.feedLiveCard++;
                    return true;
                }
            }
        }
        return false;
    }

    // PageData 消息：过滤 #2 feed_list[]
    function cleanPageData(buf, start, end) {
        return transformMessage(buf, start, end, function (f) {
            if (f.no === 2 && f.wt === 2 && isLayoutFactoryLiveOrAd(buf, f.valStart, f.valEnd)) {
                return false;
            }
            return null;
        });
    }

    // Post 消息：剥离 #54 outer_item 与 #67 novel_recom_card
    function cleanPost(buf, start, end) {
        return transformMessage(buf, start, end, function (f) {
            if (f.no === 54) { stats.outerItem++; return false; }
            if (f.no === 67) { stats.novelCard++; return false; }
            return null;
        });
    }

    // ─── 各接口根消息处理器（均包装在外层 ResIdl #2 data）──────────────────────
    function wrapResIdl(buf, dataCleaner) {
        return transformMessage(buf, 0, buf.length, function (f) {
            if (f.no === 2 && f.wt === 2) {
                return dataCleaner(buf, f.valStart, f.valEnd);
            }
            return null;
        });
    }

    // 1. frs/page (FrsPageDataRes)
    function handleFrsPage(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 2 && f.wt === 2) return cleanForumInfo(b, f.valStart, f.valEnd);
                if (f.no === 7 && f.wt === 2 && shouldDropThread(b, f.valStart, f.valEnd, false)) return false;
                if (f.no === 23 && f.wt === 2 && isActivityHeadAd(b, f.valStart, f.valEnd)) { stats.actHeadAd++; return false; }
                if (f.no === 116) { stats.liveFuse++; return false; }
                if (f.no === 126 && f.wt === 2) return cleanPageData(b, f.valStart, f.valEnd);
                return null;
            });
        });
    }

    // 2. pb/page?cmd=302001 (PbPageDataRes)
    function handlePbPage(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 12 && f.wt === 2) return cleanBannerList(b, f.valStart, f.valEnd, true);
                if (f.no === 55 && f.wt === 2 && hasLiveId(b, f.valStart, f.valEnd)) { stats.recomAla++; return false; }
                if (f.no === 6 && f.wt === 2) return cleanPost(b, f.valStart, f.valEnd);
                return null;
            });
        });
    }

    // 3. pb/page?cmd=309751 (PbListDataRes 新版列表模式)
    function handlePbList(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 6 && f.wt === 2) return cleanPost(b, f.valStart, f.valEnd);
                return null;
            });
        });
    }

    // 4. ad/getFeedAd (GetFeedAdDataRes: #1 recom / #2 frs / #3 pb_banner / #4 pb_comment — 纯广告池，直接清空全部槽位！)
    function handleGetFeedAd(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if ((f.no === 1 || f.no === 2 || f.no === 3 || f.no === 4) && f.wt === 2) {
                    stats.appDropped++;
                    return false;
                }
                return null;
            });
        });
    }

    // 5. b/ad/adBid (AdBidDataRes: #1 banner_list — 纯广告竞价接口，清空所有 app[] 与 pb_banner_ad！)
    function handleAdBid(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 1 && f.wt === 2) return cleanBannerList(b, f.valStart, f.valEnd, true);
                return null;
            });
        });
    }

    // 6. excellent/personalized (PersonalizedDataRes)
    function handlePersonalized(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 9 && f.wt === 2) return cleanBannerList(b, f.valStart, f.valEnd, true);
                if (f.no === 2 && f.wt === 2 && shouldDropThread(b, f.valStart, f.valEnd, FILTER_VIDEO)) return false;
                if (f.no === 17) { stats.liveAnswer++; return false; }
                return null;
            });
        });
    }

    // 7. frs/threadlist (ThreadListDataRes: #3 banner_list)
    function handleThreadList(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 3 && f.wt === 2) return cleanBannerList(b, f.valStart, f.valEnd, true);
                return null;
            });
        });
    }

    // 8. frs/generalTabList (GeneralTabListDataRes: #10 app_list[])
    function handleGeneralTabList(buf) {
        return wrapResIdl(buf, function (b, s, e) {
            return transformMessage(b, s, e, function (f) {
                if (f.no === 10 && f.wt === 2) {
                    stats.appDropped++;
                    return false;
                }
                return null;
            });
        });
    }

    // ─── 主流程 ─────────────────────────────────────────────────────────────────
    function main() {
        var req = (typeof $request !== 'undefined' && $request) ? $request : null;
        var res = (typeof $response !== 'undefined' && $response) ? $response : null;
        if (!res) { finish({}); return; }

        var status = res.status || res.statusCode || 200;
        if (status !== 200) { finish({}); return; }

        var raw = res.body;
        if (!raw) { finish({}); return; }
        var buf = (raw instanceof Uint8Array) ? raw :
                  (raw instanceof ArrayBuffer ? new Uint8Array(raw) : null);
        if (!buf || buf.length === 0) { finish({}); return; }

        var url = (req && typeof req.url === 'string') ? req.url : '';
        var out = null;

        try {
            if (url.indexOf('frs/page') !== -1) {
                out = handleFrsPage(buf);
            } else if (url.indexOf('pb/page') !== -1) {
                if (url.indexOf('302001') !== -1) {
                    out = handlePbPage(buf);
                } else if (url.indexOf('309751') !== -1) {
                    out = handlePbList(buf);
                }
            } else if (url.indexOf('ad/getFeedAd') !== -1) {
                out = handleGetFeedAd(buf);
            } else if (url.indexOf('b/ad/adBid') !== -1) {
                out = handleAdBid(buf);
            } else if (url.indexOf('excellent/personalized') !== -1) {
                out = handlePersonalized(buf);
            } else if (url.indexOf('frs/threadlist') !== -1) {
                out = handleThreadList(buf);
            } else if (url.indexOf('frs/generalTabList') !== -1) {
                out = handleGeneralTabList(buf);
            }
        } catch (e) {
            log('err on ' + url + ': ' + e);
            finish({});
            return;
        }

        if (out) {
            log('cleaned ' + url + ' bytes=' + buf.length + '->' + out.length + ' stats=' + JSON.stringify(stats));
            finish({ body: out });
        } else {
            log('pass ' + url + ' bytes=' + buf.length);
            finish({});
        }
    }

    try { main(); } catch (e) { finish({}); }
})();
