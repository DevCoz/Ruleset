/**
 * tieba-json-wq.js — 基于本机百度贴吧 12.96+ 沙盒实测定制的 Surge JSON 去广告脚本
 *
 * 重点覆盖（结合本机 data.db /c/s/sync 751 键实测 + NAD/AFD/Bear/PLG/Fun/UBiX 配置）：
 *   1. /c/s/sync：
 *      - 彻底关闭所有广告平台初始化开关：platform_csj_init / platform_ks_init / platform_gdt_init /
 *        platform_baidu_bqt_init / platform_ubix_init / platform_jy_init / platform_hw_init / ad_baichuan_open
 *      - 强制关闭客户端长连接 socket（lcs_strategy.conn_conf = "1"），确保后续协议走 HTTPS 经过 Surge MITM
 *      - 关闭本机实测仍开启的开屏与插屏/弹窗开关：
 *        * ios_use_mobadsdk_splash = false / ios_enable_funAd_background_switch = false /
 *          ios_enable_yundialog = false / ios_hot_splash_ad_request_config = false /
 *          request_plg_splash_ad_switch = "0" / external_splash_ad_switch_config = {} /
 *          should_global_close_bear_ad = true / screen_fill_data_result 全量关停 /
 *          interstitial_ad_config 置空 / ad_stlog_switch = "0" / ad_log_open = false
 *      - 清除悬浮挂件（floating_icon）、回帖栏广告（advertisement_config）、外部 ABTest 广告开关（external_abtest_switch）、
 *        推送诱导弹窗（push_group_strategy_config / redpacket_pop）
 *   2. /c/f/ad/getSplashAd & /tiebaads/commonbatch：直接清空开屏与看图广告数据
 *   3. /c/f/frs/page、/c/f/frs/threadlist、/c/f/frs/generalTabList：去吧头直播、活动广告头图、商品广告、直播贴、视频贴（可选）
 *   4. /c/f/pb/page、/c/f/pb/picpage：去帖子内直播推荐、outer_item 商业卡片、小说推荐卡、横幅/评论商品广告
 *   5. /c/f/excellent/personalized：去推荐页顶部横幅、直播贴、商品广告、视频贴（可选）
 *   6. /c/f/dialog/showDialog：过滤营销/抽奖/赏金/京东/翻牌弹窗（保留正常系统提示）
 *
 * 可选参数（通过 #!arguments 传入）：
 *   filter_video=0        推荐页是否过滤视频贴（默认 0=保留视频贴，1=过滤）
 *   clean_yundialog=1     是否屏蔽贴吧云控营销弹窗（默认 1）
 *   debug=0               是否打印详细命中日志（默认 0）
 */

(function () {
    'use strict';

    var ARGS = parseArgs(typeof $argument === 'string' ? $argument : '');
    var FILTER_VIDEO = ARGS.filter_video === '1';
    var CLEAN_YUNDIALOG = ARGS.clean_yundialog !== '0';
    var DEBUG = ARGS.debug === '1';

    var BIG_PREFIX = '__TBBIG_4b9c2e__';
    var BIG_GUARD_RE = /("(?:[^"\\]|\\.)*")|(^|[:\[,\s])(-?\d{16,})(?=\s*[,\]\}]|\s*$)/g;
    var BIG_RESTORE_RE = new RegExp('"' + BIG_PREFIX + '(-?\\d+)"', 'g');

    var finished = false;
    function finish(obj) {
        if (finished) return;
        finished = true;
        try { $done(obj || {}); } catch (e) {}
    }

    function log(msg) {
        if (DEBUG) {
            try { console.log('[tieba-wq] ' + msg); } catch (e) {}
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

    // ─── /c/s/sync 开关表（结合本机 data.db 751 键 + 真实 /c/s/sync 响应实测）────────
    var SYNC_DISABLE_SWITCHES = {
        platform_csj_init: 1,
        platform_ks_init: 1,
        platform_gdt_init: 1,
        platform_baidu_bqt_init: 1,
        platform_ubix_init: 1,
        platform_jy_init: 1,
        platform_hw_init: 1,
        platform_beizi_init: 1,
        platform_sigmob_init: 1,
        platform_jad_init: 1,
        ad_baichuan_open: 1,
        '12_30_fun_sdk_init_switch': 1,
        splash_ad_gdt_switch: 1,
        ios_use_mobadsdk_splash: 1,
        ios_enable_funAd_background_switch: 1,
        ios_hot_splash_ad_request_config: 1,
        request_plg_splash_ad_switch: 1,
        video_bear_flow_switch: 1,
        ios_show_swangame_enable: 1,
        ad_sale_spread_icon: 1,
        ad_log_open: 1,
        ad_stlog_switch: 1,
        third_ad_download_log_switch: 1,
        ios_use_httpdnssdk: 1,
        android_use_httpdnssdk_new: 1
    };

    function handleSync(body) {
        var n = 0;

        // 1. 悬浮图标与回帖栏广告
        if (body.floating_icon) { body.floating_icon = null; n++; }
        if (body.advertisement_config) { body.advertisement_config = null; n++; }
        if (body.redpacket_pop) { body.redpacket_pop = null; n++; }
        if (CLEAN_YUNDIALOG && body.push_group_strategy_config) {
            body.push_group_strategy_config = null;
            n++;
        }

        // 2. 外部 ABTest 广告开关
        if (isObj(body.cloud_control_data_info) && isObj(body.cloud_control_data_info.common_config)) {
            if (body.cloud_control_data_info.common_config.external_abtest_switch) {
                body.cloud_control_data_info.common_config.external_abtest_switch = null;
                n++;
            }
        }

        // 3. config.switch 数组（核心：关闭所有第三方广告 SDK 初始化 + 开屏 + 云弹窗）
        if (isObj(body.config) && isArr(body.config.switch)) {
            var sw = body.config.switch;
            for (var i = 0; i < sw.length; i++) {
                var item = sw[i];
                if (!isObj(item) || typeof item.name !== 'string') continue;
                var name = item.name;
                if (Object.prototype.hasOwnProperty.call(SYNC_DISABLE_SWITCHES, name) ||
                    (CLEAN_YUNDIALOG && name === 'ios_enable_yundialog')) {
                    if (item.type !== '0' && item.type !== 0 && item.type !== false) {
                        item.type = (typeof item.type === 'boolean') ? false : '0';
                        n++;
                    }
                } else if (name === 'should_global_close_bear_ad' || name === 'ios_force_remove_splash_ad_logic') {
                    if (item.type !== '1' && item.type !== 1 && item.type !== true) {
                        item.type = (typeof item.type === 'boolean') ? true : '1';
                        n++;
                    }
                }
            }
        }

        // 4. 顶层直出布尔/字符串广告与开屏配置（兼容新版 sync 字段平铺）
        var zeroFields = [
            'ad_stlog_switch', 'ad_log_open', 'request_plg_splash_ad_switch',
            'ios_use_mobadsdk_splash', 'ios_enable_funAd_background_switch',
            'ios_hot_splash_ad_request_config', 'platform_ubix_init',
            'platform_csj_init', 'platform_ks_init', 'platform_gdt_init',
            'platform_baidu_bqt_init', 'video_bear_flow_switch', 'short_novel_flag'
        ];
        if (CLEAN_YUNDIALOG) zeroFields.push('ios_enable_yundialog');
        for (var z = 0; z < zeroFields.length; z++) {
            var fk = zeroFields[z];
            if (Object.prototype.hasOwnProperty.call(body, fk) && body[fk] !== '0' && body[fk] !== 0 && body[fk] !== false) {
                body[fk] = (typeof body[fk] === 'boolean') ? false : '0';
                n++;
            }
        }
        if (Object.prototype.hasOwnProperty.call(body, 'should_global_close_bear_ad') && !body.should_global_close_bear_ad) {
            body.should_global_close_bear_ad = true;
            n++;
        }
        if (isObj(body.external_splash_ad_switch_config)) {
            body.external_splash_ad_switch_config = {};
            n++;
        }
        if (isObj(body.interstitial_ad_config)) {
            body.interstitial_ad_config = {};
            n++;
        }

        // 5. 开屏填充（小熊 / 序章 / 序章 CPC）
        if (isObj(body.screen_fill_data_result)) {
            var sf = body.screen_fill_data_result;
            var sfKeys = [
                'screen_fill_advertisement_bear_switch',
                'screen_fill_advertisement_plj_switch',
                'screen_fill_advertisement_plj_cpc_switch'
            ];
            for (var s = 0; s < sfKeys.length; s++) {
                if (sf[sfKeys[s]] && sf[sfKeys[s]] !== '0') {
                    sf[sfKeys[s]] = '0';
                    n++;
                }
            }
            if (sf.screen_fill_advertisement_plg_ad_bidding) {
                sf.screen_fill_advertisement_plg_ad_bidding = 0;
                n++;
            }
        }

        // 5.5 实测 /c/s/sync 中的 ad_adsense（含 ssp_ad_conf 竞价配置与 afd_sync_config）、adload_config、home_screen_ad
        if (isObj(body.ad_adsense)) {
            if (isArr(body.ad_adsense.ssp_ad_conf) && body.ad_adsense.ssp_ad_conf.length) {
                body.ad_adsense.ssp_ad_conf = [];
                n++;
            }
            if (isObj(body.ad_adsense.action_control)) {
                body.ad_adsense.action_control = {};
                n++;
            }
            if (body.ad_adsense.ad_collect_switch && body.ad_adsense.ad_collect_switch !== '0') {
                body.ad_adsense.ad_collect_switch = '0';
                n++;
            }
        }
        if (isObj(body.adload_config)) {
            if (body.adload_config.ad_feed_ad_home_blocked !== '1') { body.adload_config.ad_feed_ad_home_blocked = '1'; n++; }
            if (body.adload_config.ad_feed_ad_frs_blocked !== '1') { body.adload_config.ad_feed_ad_frs_blocked = '1'; n++; }
            if (body.adload_config.ad_feed_ad_pb_blocked !== '1') { body.adload_config.ad_feed_ad_pb_blocked = '1'; n++; }
        }
        if (isObj(body.home_screen_ad)) {
            body.home_screen_ad = null;
            n++;
        }
        if (body.ad_num_competition_frs && body.ad_num_competition_frs !== '0') {
            body.ad_num_competition_frs = '0';
            n++;
        }
        if (body.ad_num_competition_personalize && body.ad_num_competition_personalize !== '0') {
            body.ad_num_competition_personalize = '0';
            n++;
        }

        // 6. 强制关闭贴吧私有长连接 Socket（否则帖子/吧内流量绕过 HTTPS 不进 Surge）
        if (isObj(body.lcs_strategy) && body.lcs_strategy.conn_conf !== '1') {
            body.lcs_strategy.conn_conf = '1';
            n++;
        }

        return n;
    }

    // ─── 通用列表清理工具 ───────────────────────────────────────────────────────
    function removeGoodsInfo(appList) {
        if (!isArr(appList)) return 0;
        var n = 0;
        for (var i = 0; i < appList.length; i++) {
            var item = appList[i];
            if (isObj(item) && isArr(item.goods_info) && item.goods_info.length > 0) {
                n += item.goods_info.length;
                item.goods_info = [];
            }
        }
        return n;
    }

    function filterThreads(list, filterVideo) {
        if (!isArr(list)) return 0;
        var n = 0;
        for (var i = list.length - 1; i >= 0; i--) {
            var it = list[i];
            if (!isObj(it)) continue;
            var drop = false;
            if (it.ala_info) drop = true;
            else if (it.is_ad === 1 || it.is_ad === '1' || it.is_ad === true) drop = true;
            else if (it.ad_info || it.advertisement_info) drop = true;
            else if (filterVideo && it.video_info) drop = true;
            if (drop) {
                list.splice(i, 1);
                n++;
            }
        }
        return n;
    }

    function handleFrsPage(body) {
        var n = 0;
        if (isArr(body.live_fuse_forum) && body.live_fuse_forum.length) { body.live_fuse_forum = []; n++; }
        if (isObj(body.activityhead) && body.activityhead.is_ad) { body.activityhead = {}; n++; }
        if (isArr(body.thread_list)) n += filterThreads(body.thread_list, false);
        if (isObj(body.forum) && isObj(body.forum.banner_list)) n += removeGoodsInfo(body.forum.banner_list.app);
        if (isObj(body.banner_list)) n += removeGoodsInfo(body.banner_list.app);
        return n;
    }

    function handlePbPage(body) {
        var n = 0;
        if (isObj(body.recom_ala_info) && body.recom_ala_info.live_id) { body.recom_ala_info = null; n++; }
        if (isArr(body.post_list)) {
            for (var i = 0; i < body.post_list.length; i++) {
                var p = body.post_list[i];
                if (!isObj(p)) continue;
                if (p.outer_item) { p.outer_item = null; n++; }
                if (p.novel_recom_card) { p.novel_recom_card = null; n++; }
                if (p.advertisement_info) { p.advertisement_info = null; n++; }
            }
        }
        if (isObj(body.banner_list)) {
            n += removeGoodsInfo(body.banner_list.app);
            if (isObj(body.banner_list.pb_banner_ad)) {
                if (isArr(body.banner_list.pb_banner_ad.goods_info) && body.banner_list.pb_banner_ad.goods_info.length) {
                    n += body.banner_list.pb_banner_ad.goods_info.length;
                    body.banner_list.pb_banner_ad.goods_info = [];
                }
                if (body.banner_list.pb_banner_ad.live_ad) {
                    body.banner_list.pb_banner_ad.live_ad = null;
                    n++;
                }
            }
        }
        return n;
    }

    function handlePersonalized(body) {
        var n = 0;
        if (isObj(body.banner_list)) n += removeGoodsInfo(body.banner_list.app);
        if (isArr(body.thread_list)) n += filterThreads(body.thread_list, FILTER_VIDEO);
        if (body.live_answer) { body.live_answer = null; n++; }
        return n;
    }

    function handleDialog(body) {
        if (!CLEAN_YUNDIALOG) return 0;
        var s = '';
        try { s = JSON.stringify(body); } catch (e) {}
        if (/hybrid-business-ad|hybrid-main-dialog\/(?:jingdong|awardPopup|618adPopup|bountyTask|frsTaskDialog|taskWinPopup|punchTaskPopup|goodsChooseDialog|starFlipCard|commonFlipCard|genericFlipCard|springFlipCard|invitationModal|npsSecondaryPopup)|hybrid-main-frs\/(?:businessPopup|shopGuidePopup|shopOpenPopup)|raffle|bounty/i.test(s)) {
            if (isObj(body.data)) { body.data = {}; return 1; }
            if (isArr(body.dialog_list)) { body.dialog_list = []; return 1; }
        }
        return 0;
    }

    // ─── 主流程 ─────────────────────────────────────────────────────────────────
    function main() {
        var req = (typeof $request !== 'undefined' && $request) ? $request : null;
        var res = (typeof $response !== 'undefined' && $response) ? $response : null;
        if (!res || typeof res.body !== 'string' || !res.body) { finish({}); return; }

        var url = (req && typeof req.url === 'string') ? req.url : '';
        var raw = res.body;

        // 非 JSON（例如误命中的二进制 protobuf）直接放行，绝不抛异常
        var ch = raw.trim().charAt(0);
        if (ch !== '{' && ch !== '[') { finish({}); return; }

        try {
            var body = parseJson(raw);
            if (!isObj(body)) { finish({}); return; }
            var n = 0;

            if (url.indexOf('/c/f/ad/getSplashAd') !== -1) {
                if (body.error_code === 0 || body.error_code === '0') {
                    body.error_code = 2230209;
                    body.data = null;
                    n++;
                }
            } else if (url.indexOf('/tiebaads/commonbatch') !== -1) {
                if (isObj(body.res) && isArr(body.res.ad) && body.res.ad.length) {
                    n += body.res.ad.length;
                    body.res.ad = [];
                }
            } else if (url.indexOf('/c/f/pb/picpage') !== -1) {
                if (isArr(body.recom_live_list) && body.recom_live_list.length) {
                    n += body.recom_live_list.length;
                    body.recom_live_list = [];
                }
            } else if (url.indexOf('/c/s/sync') !== -1) {
                n += handleSync(body);
            } else if (url.indexOf('/c/f/frs/page') !== -1) {
                n += handleFrsPage(body);
            } else if (url.indexOf('/c/f/frs/threadlist') !== -1) {
                if (isObj(body.banner_list)) n += removeGoodsInfo(body.banner_list.app);
            } else if (url.indexOf('/c/f/frs/generalTabList') !== -1) {
                n += removeGoodsInfo(body.app_list);
            } else if (url.indexOf('/c/f/pb/page') !== -1) {
                n += handlePbPage(body);
            } else if (url.indexOf('/c/f/excellent/personalized') !== -1) {
                n += handlePersonalized(body);
            } else if (url.indexOf('/c/f/dialog/showDialog') !== -1) {
                n += handleDialog(body);
            }

            if (n > 0) {
                var out = stringifyJson(body);
                log('cleaned ' + url.split('?')[0] + ' changes=' + n + ' bytes=' + raw.length + '->' + out.length);
                finish({ body: out });
            } else {
                finish({});
            }
        } catch (e) {
            log('err on ' + url.split('?')[0] + ': ' + e);
            finish({});
        }
    }

    try { main(); } catch (e) { finish({}); }
})();
