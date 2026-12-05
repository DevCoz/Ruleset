/**
 * txcomic-noads-wq.js — 基于本机腾讯动漫 13.2.5 沙盒实测定制的 Surge 深度去广告脚本
 *
 * 目标域名：i.ac.qq.com（主 API 网关，实测来自 group.com.tencent.ied.app.comic.plist ApiBaseUrl）
 *
 * 已从沙盒实测确认的数据结构与行为：
 *   1. 开屏 / 启动配置（Documents/boot/<item_id>/bootInfo + com.tencent.ied.app.comic.plist default_boot_ad_*）：
 *      - 关闭开屏广告及第三方聚合开关（穿山甲 CSJ / Taku-TopOn / 广点通）
 *      - 清空自带开屏推漫列表（boot / splash / launch_ad）
 *   2. 首页频道 Tab（Documents/ACHomeChannel/Tabs.info）：
 *      - 移除 source_type=h5 且指向 ovact.ac.qq.com 的营销活动 Tab（如 传武复更/大王饶命3）
 *      - 关闭精选页顶部的游戏中心（game / game_action）与周边商城（mall）入口
 *   3. 「我的」页模块（Documents/MyDefaultData.txt）：
 *      - 强清硬编码广点通广告卡片（style=user_card_1r1c_ad，含 posid=2180256799533729）
 *      - 可选清理 V 会员推广卡（async=v_club_ad / style=user_card_1r1c_v_club）、福利中心/游戏中心组合卡、百宝箱里的游戏/周边/商城入口、微信小程序游戏（async=wx_mini_game）
 *   4. 漫画详情 / 阅读页 / 书架 / 信息流通用广告净化：
 *      - 剔除带广点通/穿山甲/Taku 广告位 ID（2180256799533729、889964112、b67ac4fd59892e 等）或 is_ad/ad_type/ad_info/promotion 的广告卡片
 *      - 清理支付页横幅（pay_view_banner）、阅读页商城广告（reader_shop_ad）、V 会员挽留礼包弹窗（vclub_retention_gift / retention_gift）与浮窗弹窗
 *
 * 可选参数（通过 #!arguments 传入）：
 *   clean_mine_extra=1   隐藏「我的」页 V 会员推广卡、游戏中心、福利组合卡、周边商城入口（默认 1；保留阅读历史、离线下载与基础设置）
 *   clean_home_h5=1      隐藏首页顶栏活动 H5 Tab（ovact.ac.qq.com）与精选页顶部游戏/商城图标（默认 1）
 *   clean_popups=1       屏蔽 V 会员挽留礼包、评分/活动弹窗与阅读页付费推广横幅（默认 1）
 *   debug=0              是否打印命中的路径与清理统计，便于后续按需微调（默认 0）
 */

(function () {
    'use strict';

    var ARGS = parseArgs(typeof $argument === 'string' ? $argument : '');
    var CLEAN_MINE_EXTRA = ARGS.clean_mine_extra !== '0';
    var CLEAN_HOME_H5 = ARGS.clean_home_h5 !== '0';
    var CLEAN_POPUPS = ARGS.clean_popups !== '0';
    var DEBUG = ARGS.debug === '1';

    var BIG_PREFIX = '__ACBIG_6e2f8a__';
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
            try { console.log('[txcomic-wq] ' + msg); } catch (e) {}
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

    // ─── 本机实测特征：广告位 ID、样式名、推广域、营销模块 ──────────────────────
    var KNOWN_AD_POSIDS = {
        '2180256799533729': 1, // 广点通「我的」页/信息流广告位（实测 MyDefaultData & gdt_mob_sdk.db）
        '889964112': 1,        // 穿山甲开屏广告位（实测 default_boot_ad_csj_placement_id）
        'b67ac4fd59892e': 1,   // Taku/TopOn 开屏广告位（实测 default_boot_ad_taku_splash_placement_id）
        'a67ac4fa5afcef': 1    // Taku/TopOn AppID
    };

    var AD_STYLES = {
        user_card_1r1c_ad: 1,
        ad_banner: 1,
        feed_ad: 1,
        reader_ad: 1,
        reader_shop_ad: 1,
        light_ad: 1
    };

    var MINE_EXTRA_STYLES = {
        user_card_1r1c_v_club: 1,
        user_card_1r4c_group_card: 1
    };

    var MINE_EXTRA_ASYNCS = {
        v_club_ad: 1,
        wx_mini_game: 1
    };

    var AD_URL_RE = /(?:gdt\.qq\.com|gdtimg\.com|pangolin-sdk-toutiao\.com|anythinktech\.com|toponad|takuad\.com|l\.qq\.com|amsweb-cdn|gameCenter202207|yuewen\/mini|youzan)/i;

    function isKnownPosId(v) {
        if (v === null || v === undefined) return false;
        return Object.prototype.hasOwnProperty.call(KNOWN_AD_POSIDS, String(v));
    }

    function isAdItem(o) {
        if (!isObj(o)) return false;

        // 1. 显式广告标记
        if (o.is_ad === true || o.is_ad === 1 || o.is_ad === '1') return true;
        if (o.isAd === true || o.isAd === 1 || o.isAd === 'true') return true;
        if (o.ad_flag === 1 || o.ad_flag === true) return true;
        if (o.ad_type && o.ad_type !== 0 && o.ad_type !== '0') return true;
        if (isFilled(o.ad_info) || isFilled(o.adInfo) || isFilled(o.gdt_ad) || isFilled(o.csj_ad)) return true;

        // 2. 本机实测广告样式与广告位 ID
        if (typeof o.style === 'string' && Object.prototype.hasOwnProperty.call(AD_STYLES, o.style)) return true;
        if (isKnownPosId(o.pos_id) || isKnownPosId(o.posid) || isKnownPosId(o.placement_id) || isKnownPosId(o.ad_pos_id)) return true;
        if (isObj(o.view) && isKnownPosId(o.view.title)) return true;

        // 3. 「我的」页广告卡片与可选营销卡片（MyDefaultData.txt 实测结构）
        if (CLEAN_MINE_EXTRA) {
            if (typeof o.style === 'string' && Object.prototype.hasOwnProperty.call(MINE_EXTRA_STYLES, o.style)) return true;
            if (typeof o.async === 'string' && Object.prototype.hasOwnProperty.call(MINE_EXTRA_ASYNCS, o.async)) return true;
            if (isObj(o.action)) {
                var actName = String(o.action.name || '');
                if (actName === 'yuewen/mini' || actName === 'webview/youzan2' || actName === 'v_club/join') return true;
                if (actName === 'webview/ac' && isObj(o.action.params) && typeof o.action.params.url === 'string' &&
                    (o.action.params.url.indexOf('gameCenter') !== -1 || o.action.params.url.indexOf('weekly-read-task') !== -1)) {
                    return true;
                }
            }
            // 百宝箱子项里的游戏中心/周边商城/腾漫周边
            if (isObj(o.view) && typeof o.view.title === 'string' && (
                o.view.title === '游戏中心' || o.view.title === '周边商城' || o.view.title === '腾漫周边'
            ) && isObj(o.action) && String(o.action.name || '').indexOf('webview') === 0) {
                return true;
            }
        }

        // 4. 首页频道 Tab 中的活动 H5 推广 Tab（Tabs.info 实测结构）
        if (CLEAN_HOME_H5 && o.source_type === 'h5' && typeof o.source_url === 'string' &&
            o.source_url.indexOf('ovact.ac.qq.com') !== -1) {
            return true;
        }

        // 5. 商业广告 URL
        if (typeof o.url === 'string' && AD_URL_RE.test(o.url)) return true;
        if (typeof o.jump_url === 'string' && AD_URL_RE.test(o.jump_url)) return true;

        return false;
    }

    // 开屏/启动配置中控制第三方广告 SDK 的开关字段（实测 com.tencent.ied.app.comic.plist）
    var BOOT_AD_ZERO_KEYS = [
        'boot_ad_open_state',
        'boot_ad_csj_open_state',
        'boot_ad_taku_state',
        'boot_ad_max_show_count',
        'default_boot_ad_open_state',
        'default_boot_ad_csj_open_state',
        'default_boot_ad_taku_state',
        'default_boot_ad_max_show_count',
        'splash_ad_open',
        'splash_open',
        'ad_open_state',
        'gdt_open_state',
        'csj_open_state',
        'taku_open_state'
    ];

    var AD_CONTAINER_KEYS = [
        'ad_list', 'adList', 'ads', 'ad_info', 'adInfo', 'ad_data', 'adData',
        'boot_list', 'boot_info', 'boot_ads', 'boot_ad', 'splash_ad', 'splash_list',
        'light_ad', 'reader_shop_ad', 'reader_ad', 'bottom_ad', 'banner_ad',
        'floating_ad', 'float_ad', 'popup_ad', 'ad_banners', 'pay_view_banner'
    ];

    var POPUP_CONTAINER_KEYS = [
        'retention_gift', 'vclub_retention_gift', 'vclub_limit_receive_alert',
        'surprise_gift', 'multiple_alert', 'special_gift', 'popup_list',
        'pop_window', 'grade_alert', 'floating_window'
    ];

    function sanitizeObject(node) {
        var removed = 0;

        // 关闭开屏/三方广告开关
        for (var i = 0; i < BOOT_AD_ZERO_KEYS.length; i++) {
            var bk = BOOT_AD_ZERO_KEYS[i];
            if (Object.prototype.hasOwnProperty.call(node, bk) && node[bk] !== 0 && node[bk] !== false && node[bk] !== '0') {
                node[bk] = (typeof node[bk] === 'boolean') ? false : 0;
                removed++;
            }
        }

        // 清空广告容器字段
        for (var j = 0; j < AD_CONTAINER_KEYS.length; j++) {
            var ak = AD_CONTAINER_KEYS[j];
            if (!Object.prototype.hasOwnProperty.call(node, ak)) continue;
            var av = node[ak];
            if (isArr(av) && av.length) { removed += av.length; node[ak] = []; }
            else if (isObj(av) && isFilled(av)) { delete node[ak]; removed++; }
        }

        // 清空弹窗/挽留礼包字段
        if (CLEAN_POPUPS) {
            for (var p = 0; p < POPUP_CONTAINER_KEYS.length; p++) {
                var pk = POPUP_CONTAINER_KEYS[p];
                if (!Object.prototype.hasOwnProperty.call(node, pk)) continue;
                var pv = node[pk];
                if (isArr(pv) && pv.length) { removed += pv.length; node[pk] = []; }
                else if (isObj(pv) && isFilled(pv)) { delete node[pk]; removed++; }
            }
        }

        // 清理首页「精选」Tab 顶部的游戏中心与周边商城入口（Tabs.info 实测）
        if (CLEAN_HOME_H5 && node.tab_id !== undefined && node.title !== undefined) {
            if (node.game === true) { node.game = false; removed++; }
            if (node.game_action) { delete node.game_action; removed++; }
            if (node.mall === true) { node.mall = false; removed++; }
            if (node.mall_action) { delete node.mall_action; removed++; }
        }

        return removed;
    }

    function purge(node, depth) {
        if (!node || typeof node !== 'object' || depth > 12) return 0;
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

        removed += sanitizeObject(node);

        for (var k in node) {
            if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
            var v = node[k];
            if (v && typeof v === 'object') {
                removed += purge(v, depth + 1);
            }
        }
        return removed;
    }

    // ─── 主流程 ─────────────────────────────────────────────────────────────────
    function main() {
        var req = (typeof $request !== 'undefined' && $request) ? $request : null;
        var res = (typeof $response !== 'undefined' && $response) ? $response : null;
        if (!res) { finish({}); return; }

        var url = (req && typeof req.url === 'string') ? req.url : '';
        var path = url.split('?')[0];

        // 1. 纯开屏广告 / 挽留礼包接口直接置空（保留 error_code=2，实测 Weex 代码用 2==+error_code 判断成功！）
        if (/\/VClub\/getRetentionGift\b/i.test(path) && CLEAN_POPUPS) {
            log('mock retention gift: ' + path);
            finish({ body: '{"error_code":2,"data":{}}' });
            return;
        }
        if (/\/(?:Boot|Splash)\/(?:getBoot|bootInfo|getSplash|splashAd|ad)/i.test(path) ||
            /\/Ad\/(?:getAd|list|config|splash|reader|banner)/i.test(path)) {
            log('mock boot/ad endpoint: ' + path);
            finish({ body: '{"error_code":2,"data":[]}' });
            return;
        }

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

            var removed = purge(obj, 0);

            if (aborted || Date.now() > deadline) {
                log('aborted on ' + path);
                finish({});
                return;
            }
            if (removed === 0 && !changed) {
                if (DEBUG) log('pass (0 removed): ' + path + ' bytes=' + raw.length);
                finish({});
                return;
            }

            var out = stringifyJson(obj);
            if (out === raw) {
                finish({});
            } else {
                log('cleaned ' + path + ' removed=' + removed + ' bytes=' + raw.length + '->' + out.length);
                finish({ body: out });
            }
        } catch (e) {
            log('err on ' + path + ': ' + e);
            finish({});
        }
    }

    try { main(); } catch (e) { finish({}); }
})();
