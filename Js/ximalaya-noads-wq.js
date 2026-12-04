/**
 * ximalaya-noads-wq.js — 基于本机喜马拉雅 9.5.24 沙盒实测定制的 Surge 深度去广告脚本
 *
 * 覆盖：
 *   1. 启动配置与开关（football-portal/diff2/batch、XMConfigCenter）
 *   2. 首页与发现页（focus-mobile、discovery-feed/vN/mix、discovery-category/vN/category、discovery-category/channel/queryPageTopInfo）
 *   3. 新旧播放页（mobile-playpage/playpage/tabs/v2、mobile-playpage/view、recommendInfoFeed、recommendContent*、recommend/resource/allocation、recommendTag）
 *   4. 专辑页与搜索（mobile-album/vN/album、search-web、mobile-category/vN/short/content/queryCard）
 *   5. 「我的」页与侧边栏（mobile-user/vN/homePage、mobile-user/homePage/module/sidebar、business-vip-aggregation-channel-web）
 *   6. 广告/福利/活动/领币弹窗（incentive/ting/welfare、business-marketing-fragment/reward、business-sale-promotion-guide）
 *
 * 可选参数（通过 #!arguments 传入）：
 *   clean_mine_vip=1      隐藏「我的」页 VIP 续费推广卡片/横幅与营销入口（默认 1）
 *   clean_discover_h5=1   隐藏发现页顶栏活动 H5 推广 Tab（如 itemType=8 活动页）（默认 1）
 *   clean_playpage_rec=1  隐藏播放页下方的 VIP 活动 Tab 与推荐流广告（SMALL_AD/BIG_AD）（默认 1）
 *   debug=0               是否打印脚本清理日志（默认 0）
 */

(function () {
    'use strict';

    var ARGS = parseArgs(typeof $argument === 'string' ? $argument : '');
    var CLEAN_MINE_VIP = ARGS.clean_mine_vip !== '0';
    var CLEAN_DISCOVER_H5 = ARGS.clean_discover_h5 !== '0';
    var CLEAN_PLAYPAGE_REC = ARGS.clean_playpage_rec !== '0';
    var DEBUG = ARGS.debug === '1';

    var BIG_PREFIX = '__XMBIG_7a3d2e__';
    var BIG_GUARD_RE = /("(?:[^"\\]|\\.)*")|(^|[:\[,\s])(-?\d{16,})(?=\s*[,\]\}]|\s*$)/g;
    var BIG_RESTORE_RE = new RegExp('"' + BIG_PREFIX + '(-?\\d+)"', 'g');

    var MAX_BODY_SIZE = 2621440;
    var NODE_BUDGET = 120000;
    var TIME_BUDGET = 2500;
    var nodeCount = 0;
    var deadline = 0;
    var aborted = false;
    var changed = false;
    var finished = false;

    function finish(obj) {
        if (finished) return;
        finished = true;
        try { $done(obj || {}); } catch (e) {}
    }

    function log(msg) {
        if (DEBUG) {
            try { console.log('[ximalaya-wq] ' + msg); } catch (e) {}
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

    function isArr(v) { return Object.prototype.toString.call(v) === '[object Array]'; }
    function isObj(v) { return !!(v && typeof v === 'object' && !isArr(v)); }

    function isFilled(v) {
        if (!v) return false;
        if (typeof v === 'string') return v.length > 0;
        if (isArr(v)) return v.length > 0;
        if (typeof v === 'object') {
            for (var k in v) {
                if (Object.prototype.hasOwnProperty.call(v, k)) return true;
            }
        }
        return false;
    }

    function looksLikeJson(s) {
        for (var i = 0; i < s.length && i < 64; i++) {
            var c = s.charAt(i);
            if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\uFEFF') continue;
            return c === '{' || c === '[';
        }
        return false;
    }

    function parseJson(text) {
        BIG_GUARD_RE.lastIndex = 0;
        var guarded = text.replace(BIG_GUARD_RE, function (m, str, lead, num) {
            if (str) return str;
            return lead + '"' + BIG_PREFIX + num + '"';
        });
        return JSON.parse(guarded);
    }

    function stringifyJson(obj) {
        return JSON.stringify(obj).replace(BIG_RESTORE_RE, '$1');
    }

    // ─── 通用广告条目识别 ───────────────────────────────────────────────────────
    var AD_BIZ_TYPES = {
        SMALL_AD: 1,
        BIG_AD: 1,
        AD: 1,
        AD_CARD: 1,
        VIP_TOP_CONTENT: 1,
        VIP_ACTIVITY_123: 1,
        CHILD_ACTIVITY_123: 1,
        READING_ACTIVITY_123: 1,
        MASTER_CLASS_SPRING: 1,
        VipTopTab: 1,
        VipActivity123: 1
    };

    var AD_DOMAIN_RE = /(?:adse|adbehavior|ad\.|tmead\.|gdt\.qq\.com|gdtimg\.com|gtimg\.cn\/141\/|jzt\.jd\.com|mktbrand\.|mktsound\.)/i;

    function isAdItem(o) {
        if (!isObj(o)) return false;

        if (o.isAd === true || o.isAd === 1 || o.isAd === 'true') return true;
        if (o.is_ad === true || o.is_ad === 1 || o.is_ad === '1') return true;
        if (isFilled(o.adInfo) || isFilled(o.ad_info) || isFilled(o.adData) || isFilled(o.adMark)) return true;
        if (o.adId && (o.adType || o.ad_type || o.clickUrl || o.thirdShowStatUrls)) return true;

        var bt = o.bizType || o.contentType || o.type || o.moduleType || '';
        if (typeof bt === 'string' && Object.prototype.hasOwnProperty.call(AD_BIZ_TYPES, bt)) {
            if (bt === 'SMALL_AD' || bt === 'BIG_AD' || bt === 'AD' || bt === 'AD_CARD') return true;
            if (CLEAN_PLAYPAGE_REC) return true;
        }
        if (typeof o.moduleType === 'string' && (
            o.moduleType.indexOf('ad_') === 0 ||
            o.moduleType === 'ad' ||
            o.moduleType === 'focus_ad' ||
            o.moduleType === 'operation_ad'
        )) return true;

        if (isObj(o.item) && isAdItem(o.item)) return true;
        if (isObj(o.rawData) && isAdItem(o.rawData)) return true;

        if (typeof o.link === 'string' && AD_DOMAIN_RE.test(o.link)) return true;
        if (typeof o.realLink === 'string' && AD_DOMAIN_RE.test(o.realLink)) return true;

        return false;
    }

    var AD_FIELD_KEYS = [
        'adInfo', 'ad_info', 'adData', 'adList', 'adCards', 'adBanner',
        'adBanners', 'floatingAd', 'floatAd', 'popupAd', 'splashAd',
        'soundPatchAd', 'playPageTip', 'defaultResource', 'shoppingCard',
        'adWelfareTips', 'welfarePopup', 'operationModal', 'commercialPopup'
    ];

    function purge(node, depth) {
        if (!node || typeof node !== 'object' || depth > 11) return 0;
        if (aborted) return 0;
        nodeCount++;
        if (nodeCount > NODE_BUDGET || ((nodeCount & 255) === 0 && Date.now() > deadline)) {
            aborted = true;
            return 0;
        }

        var removed = 0;
        if (isArr(node)) {
            for (var i = node.length - 1; i >= 0; i--) {
                if (isAdItem(node[i])) {
                    node.splice(i, 1);
                    removed++;
                } else {
                    removed += purge(node[i], depth + 1);
                }
            }
            return removed;
        }

        for (var j = 0; j < AD_FIELD_KEYS.length; j++) {
            var k = AD_FIELD_KEYS[j];
            if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
            var v = node[k];
            if (isArr(v) && v.length) { removed += v.length; node[k] = []; }
            else if (isObj(v) && isFilled(v)) { delete node[k]; removed++; }
        }

        for (var key in node) {
            if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
            var val = node[key];
            if (val && typeof val === 'object') removed += purge(val, depth + 1);
        }
        return removed;
    }

    function filterFocusList(arr, requireOpenScheme) {
        if (!isArr(arr)) return 0;
        var removed = 0;
        for (var i = arr.length - 1; i >= 0; i--) {
            var it = arr[i];
            if (!isObj(it)) continue;
            var rl = String(it.realLink || it.link || '');
            var bad = isAdItem(it) ||
                (requireOpenScheme && rl && rl.indexOf('open') === -1 && rl.indexOf('iting://') !== 0);
            if (bad) {
                arr.splice(i, 1);
                removed++;
            }
        }
        return removed;
    }

    // ─── 各业务接口专项处理器 ───────────────────────────────────────────────────

    // 1. 启动配置 diff2/batch（去除 ad / toc 广告与投放配置，关闭客户端广告开关）
    function handleDiff2Batch(obj) {
        var removed = 0;
        if (isObj(obj.json)) {
            var drop = ['ad', 'toc', 'adConfig', 'tmeAd', 'gdtConfig', 'splashConfig', 'welfarePopup'];
            for (var i = 0; i < drop.length; i++) {
                if (Object.prototype.hasOwnProperty.call(obj.json, drop[i])) {
                    delete obj.json[drop[i]];
                    removed++;
                }
            }
        }
        removed += purge(obj, 0);
        return removed;
    }

    // 2. 首页焦点轮播 focus-mobile
    function handleFocusMobile(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.header) && isObj(obj.header[0]) && isObj(obj.header[0].item) &&
            isArr(obj.header[0].item.list) && isObj(obj.header[0].item.list[0])) {
            removed += filterFocusList(obj.header[0].item.list[0].data, false);
        }
        if (isObj(obj.focusImages)) removed += filterFocusList(obj.focusImages.data, false);
        if (isArr(obj.data)) removed += filterFocusList(obj.data, false);
        return removed;
    }

    // 3. 发现页信息流 discovery-feed/vN/mix
    function handleDiscoveryFeed(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.header)) {
            if (isObj(obj.header[0]) && isObj(obj.header[0].item) &&
                isArr(obj.header[0].item.list) && isObj(obj.header[0].item.list[0])) {
                removed += filterFocusList(obj.header[0].item.list[0].data, true);
            }
            for (var i = obj.header.length - 1; i >= 0; i--) {
                var h = obj.header[i];
                if (isObj(h) && isObj(h.item) && (h.item.moduleType === 'ad' || isAdItem(h.item))) {
                    obj.header.splice(i, 1);
                    removed++;
                }
            }
        }
        if (isArr(obj.body)) {
            for (var j = obj.body.length - 1; j >= 0; j--) {
                var b = obj.body[j];
                if (isAdItem(b) || (isObj(b) && isObj(b.item) && isFilled(b.item.adInfo))) {
                    obj.body.splice(j, 1);
                    removed++;
                }
            }
        }
        return removed;
    }

    // 4. 分类页 & 顶栏 Tab（discovery-category）
    function handleDiscoveryCategory(obj) {
        var removed = purge(obj, 0);
        if (isObj(obj.focusImages)) removed += filterFocusList(obj.focusImages.data, true);
        if (CLEAN_DISCOVER_H5) {
            var lists = [];
            if (isArr(obj.tabList)) lists.push(obj.tabList);
            if (isObj(obj.data) && isArr(obj.data.tabList)) lists.push(obj.data.tabList);
            if (isArr(obj.customTabList)) lists.push(obj.customTabList);
            for (var k = 0; k < lists.length; k++) {
                var list = lists[k];
                for (var i = list.length - 1; i >= 0; i--) {
                    var t = list[i];
                    if (!isObj(t)) continue;
                    // 实测 findTabData.dat: itemType=8 且 url 指向 pages.ximalaya.com/mkt/act/ 为营销活动页 Tab
                    var u = String(t.url || '');
                    if ((t.itemType === 8 && u.indexOf('/mkt/act/') !== -1) ||
                        (typeof t.tabId === 'string' && t.tabId.indexOf('html5-') === 0 && u.indexOf('/mkt/') !== -1)) {
                        list.splice(i, 1);
                        removed++;
                    }
                }
            }
        }
        return removed;
    }

    // 5. 新旧播放页（mobile-playpage/playpage/*、mobile-playpage/view/*）
    function handlePlaypage(obj) {
        var removed = purge(obj, 0);
        if (isObj(obj.data) && isObj(obj.data.playpage)) {
            var pp = obj.data.playpage;
            if (isObj(pp.resourceMap)) {
                var rmKeys = ['defaultResource', 'playPageTip', 'adResource', 'vipBanner', 'shoppingCard', 'activityBanner'];
                for (var i = 0; i < rmKeys.length; i++) {
                    if (Object.prototype.hasOwnProperty.call(pp.resourceMap, rmKeys[i])) {
                        delete pp.resourceMap[rmKeys[i]];
                        removed++;
                    }
                }
            }
            if (isArr(pp.tabList) && CLEAN_PLAYPAGE_REC) {
                for (var j = pp.tabList.length - 1; j >= 0; j--) {
                    var tb = pp.tabList[j];
                    if (isObj(tb) && (
                        Object.prototype.hasOwnProperty.call(AD_BIZ_TYPES, tb.bizType || '') ||
                        (typeof tb.url === 'string' && tb.url.indexOf('/mkt/') !== -1)
                    )) {
                        pp.tabList.splice(j, 1);
                        removed++;
                    }
                }
            }
        }
        // 新版播放页推荐流 (recommendInfoFeed / recommendContentV2 / recommendTag)
        if (isObj(obj.data)) {
            var arrKeys = ['list', 'items', 'recommendList', 'tabs', 'streamList', 'elements'];
            for (var k = 0; k < arrKeys.length; k++) {
                var arr = obj.data[arrKeys[k]];
                if (!isArr(arr)) continue;
                for (var idx = arr.length - 1; idx >= 0; idx--) {
                    if (isAdItem(arr[idx])) {
                        arr.splice(idx, 1);
                        removed++;
                    }
                }
            }
        }
        return removed;
    }

    // 6. 「我的」页 & 侧边栏（mobile-user/vN/homePage、mobile-user/homePage/module/sidebar）
    var MINE_KEEP_MODULES = {
        service: 1,
        baseService: 1,
        myService: 1,
        myData: 1,
        userInfo: 1,
        listenData: 1
    };

    var MINE_DROP_MODULES = {
        ad: 1,
        vipCard: 1,
        vipBanner: 1,
        vipGuidance: 1,
        vipEntrance: 1,
        promotion: 1,
        welfare: 1,
        activity: 1,
        banner: 1,
        operation: 1,
        recommend: 1,
        shopping: 1,
        creditCenter: 1,
        goldCoin: 1
    };

    function handleMine(obj) {
        var removed = purge(obj, 0);
        if (!CLEAN_MINE_VIP) return removed;

        // 实测 mineVipCardEntranceCacheKey: cardList 包含 VIP 续费/儿童会员推销卡
        if (isArr(obj.cardList)) {
            var hasVipPromo = false;
            for (var c = 0; c < obj.cardList.length; c++) {
                if (isObj(obj.cardList[c]) && (obj.cardList[c].vipTraitType || obj.cardList[c].sourceVipType)) {
                    hasVipPromo = true;
                    break;
                }
            }
            if (hasVipPromo) {
                removed += obj.cardList.length;
                obj.cardList = [];
            }
        }
        if (isObj(obj.data) && isArr(obj.data.cardList)) {
            for (var dc = obj.data.cardList.length - 1; dc >= 0; dc--) {
                var item = obj.data.cardList[dc];
                if (isObj(item) && (item.vipTraitType || item.sourceVipType || isAdItem(item))) {
                    obj.data.cardList.splice(dc, 1);
                    removed++;
                }
            }
        }

        // 模块列表（data.serviceModule / data.modules / data.list）
        var containers = [];
        if (isArr(obj.data)) containers.push(obj.data);
        if (isObj(obj.data)) {
            if (isArr(obj.data.modules)) containers.push(obj.data.modules);
            if (isArr(obj.data.list)) containers.push(obj.data.list);
            if (isArr(obj.data.serviceModule)) containers.push(obj.data.serviceModule);
            if (isObj(obj.data.vipCard)) { delete obj.data.vipCard; removed++; }
            if (isObj(obj.data.vipBanner)) { delete obj.data.vipBanner; removed++; }
        }
        for (var m = 0; m < containers.length; m++) {
            var list = containers[m];
            for (var i = list.length - 1; i >= 0; i--) {
                var mod = list[i];
                if (!isObj(mod)) continue;
                var mt = String(mod.moduleType || mod.type || mod.code || '');
                if (Object.prototype.hasOwnProperty.call(MINE_KEEP_MODULES, mt)) continue;
                if (Object.prototype.hasOwnProperty.call(MINE_DROP_MODULES, mt) ||
                    mt.indexOf('vip') !== -1 || mt.indexOf('ad') !== -1 ||
                    mt.indexOf('banner') !== -1 || mt.indexOf('welfare') !== -1) {
                    list.splice(i, 1);
                    removed++;
                }
            }
        }
        return removed;
    }

    // 7. 专辑页 & 搜索页
    function handleAlbumOrSearch(obj) {
        var removed = purge(obj, 0);
        if (isObj(obj.data)) {
            if (isArr(obj.data.adList) && obj.data.adList.length) { removed += obj.data.adList.length; obj.data.adList = []; }
            if (isObj(obj.data.vipBanner)) { delete obj.data.vipBanner; removed++; }
            if (isObj(obj.data.albumAd)) { delete obj.data.albumAd; removed++; }
        }
        return removed;
    }

    // ─── 主流程 ─────────────────────────────────────────────────────────────────
    function main() {
        var req = (typeof $request !== 'undefined' && $request) ? $request : null;
        var res = (typeof $response !== 'undefined' && $response) ? $response : null;
        if (!res) { finish({}); return; }

        var url = (req && typeof req.url === 'string') ? req.url : '';
        var raw = res.body;
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_BODY_SIZE) {
            finish({});
            return;
        }
        if (!looksLikeJson(raw)) {
            finish({});
            return;
        }

        deadline = Date.now() + TIME_BUDGET;
        nodeCount = 0;
        aborted = false;
        changed = false;

        try {
            var obj = parseJson(raw);
            if (!obj || typeof obj !== 'object') { finish({}); return; }

            var removed = 0;
            if (url.indexOf('/football-portal/diff2/batch') !== -1) {
                removed = handleDiff2Batch(obj);
            } else if (url.indexOf('/focus-mobile/') !== -1) {
                removed = handleFocusMobile(obj);
            } else if (url.indexOf('/discovery-feed/') !== -1) {
                removed = handleDiscoveryFeed(obj);
            } else if (url.indexOf('/discovery-category/') !== -1) {
                removed = handleDiscoveryCategory(obj);
            } else if (url.indexOf('/mobile-playpage/') !== -1) {
                removed = handlePlaypage(obj);
            } else if (url.indexOf('/mobile-user/') !== -1 || url.indexOf('/business-vip-aggregation-channel-web/') !== -1) {
                removed = handleMine(obj);
            } else if (url.indexOf('/mobile-album/') !== -1 || url.indexOf('/search-') !== -1 || url.indexOf('/mobile-category/') !== -1) {
                removed = handleAlbumOrSearch(obj);
            } else {
                removed = purge(obj, 0);
            }

            if (aborted || Date.now() > deadline) {
                log('aborted: ' + url.split('?')[0]);
                finish({});
                return;
            }
            if (removed === 0 && !changed) {
                finish({});
                return;
            }

            var out = stringifyJson(obj);
            if (out === raw) {
                finish({});
            } else {
                log('cleaned ' + url.split('?')[0] + ' removed=' + removed + ' bytes=' + raw.length + '->' + out.length);
                finish({ body: out });
            }
        } catch (e) {
            log('err: ' + e);
            finish({});
        }
    }

    try { main(); } catch (e) { finish({}); }
})();
