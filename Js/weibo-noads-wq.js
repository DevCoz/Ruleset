/**
 * weibo-noads-wq.js — 基于本机微博 16.12.0 实测数据定制的 Surge 深度去广告脚本
 *
 * 覆盖：
 *   1. 开屏实时广告（bootrealtime.uve.weibo.com/v3/ad/realtime、sdkad.php、wbpullad*.lua）
 *   2. 首页推荐/关注信息流（container_timeline*、friends_timeline、unread_hot_timeline、flowlist 等）
 *   3. 正文详情页 & 新版评论流（container_detail、container_detail_comment、comments/build_comments、extend）
 *   4. 发现页 & 热搜 & 搜索结果（search/finder、finder/finder、search/container_*、searchall、flowpage、cardlist）
 *   5. 视频流 & 播客（video/flow_*、video/tiny_stream*、video/home_channels、stories/video_stream）
 *   6. 我的页 & 个人主页（profile/me、profile/container_timeline、profile/statuses、profile/userinfo）
 *   7. 营销弹窗/浮窗/红包/日推下发（push/daily、remind/unread_count、client/interrupt、ug/read/redpacket/config 等）
 *   8. 微博 H5 / 私信 / 商业卡片接口
 *
 * 可选参数（通过 #!arguments 传入）：
 *   clean_profile_me=1  移除「我的」页任务中心/会员横幅/装扮商城等营销卡片（默认 1）
 *   clean_detail_extra=1 移除正文页「大家都在搜」/ AI 评论总结卡片（默认 1）
 *   clean_finder_ads=1  移除发现页 VIP 广告频道、热搜置顶推广、商业 banner 与开启个性化推荐提示（默认 1）
 *   debug=0             是否打印命中日志（默认 0）
 */

(function () {
    'use strict';

    // ─── 参数解析 ───────────────────────────────────────────────────────────────
    var ARGS = parseArgs(typeof $argument === 'string' ? $argument : '');
    var CLEAN_PROFILE_ME = ARGS.clean_profile_me !== '0';
    var CLEAN_DETAIL_EXTRA = ARGS.clean_detail_extra !== '0';
    var CLEAN_FINDER_ADS = ARGS.clean_finder_ads !== '0';
    var DEBUG = ARGS.debug === '1';

    // ─── BigInt 保护（保留 16+ 位微博 mid / id 精度）───────────────────────────
    var BIG_PREFIX = '__WBBIG_9c4e1f__';
    var BIG_GUARD_RE = /("(?:[^"\\]|\\.)*")|(^|[:\[,\s])(-?\d{16,})(?=\s*[,\]\}]|\s*$)/g;
    var BIG_RESTORE_RE = new RegExp('"' + BIG_PREFIX + '(-?\\d+)"', 'g');

    // ─── 运行预算（防止超大响应拖慢 Network Extension）─────────────────────────
    var MAX_BODY_SIZE = 2621440; // 2.5 MB
    var NODE_BUDGET = 150000;
    var TIME_BUDGET = 2500;
    var nodeCount = 0;
    var deadline = 0;
    var aborted = false;
    var changed = false;
    var finished = false;

    function finish(obj) {
        if (finished) return;
        finished = true;
        try {
            $done(obj || {});
        } catch (e) {}
    }

    function log(msg) {
        if (DEBUG) {
            try { console.log('[weibo-wq] ' + msg); } catch (e) {}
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

    function isArr(v) {
        return Object.prototype.toString.call(v) === '[object Array]';
    }

    function isObj(v) {
        return !!(v && typeof v === 'object' && !isArr(v));
    }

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

    function hasKey(dict, key) {
        if (typeof key !== 'string' && typeof key !== 'number') return false;
        return Object.prototype.hasOwnProperty.call(dict, key);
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

    function routeOf(url) {
        var m = url.match(/^https?:\/\/([^\/]+)(\/[^?#]*)?/i);
        var host = (m && m[1]) ? m[1].toLowerCase() : '';
        var path = (m && m[2]) ? m[2] : '';
        var i = path.indexOf('/2/');
        var sub = i >= 0 ? path.substring(i + 3) : path.replace(/^\//, '');
        sub = sub.replace(/\.json$/i, '').replace(/\/+$/, '');
        return { host: host, path: path, route: sub };
    }

    // ─── 广告/推广识别规则 ──────────────────────────────────────────────────────
    var AD_ITEMID_RE = /(?:^|[,;\s|])(?:c_type|t):51(?:[,\s;|]|$)|is_ad_pos|region_data|infeed_may_interest_in|infeed_friends_recommend|infeed_weibo_mall|feed_-_invite|ads_word|ad_card|pos_homepage|UVEAD|KA-\d+/i;
    var AD_URL_RE = /(?:uve|biz|ad)\.weibo\.c(?:om|n)|simg\.s\.weibo\.com\/ads\/|stock\.weibo\.cn\/finder\/ad/i;
    var AD_TREND_NAMES = {
        super_topic_recommend_card: 1,
        recommend_video_card: 1
    };

    // 「我的」页营销卡片白名单外需剔除的已知广告/任务/电商/活动 itemId
    var PROFILE_ME_DROP_IDS = {
        '100505_-_renwu': 1,        // 任务中心/领红包
        '100505_-_diamond': 1,      // 钻石/激励推广卡
        '100505_-_chds': 1,         // 超话大使/推广卡
        '100505_-_aibanliao': 1,    // AI 伴聊推广
        '100505_-_worldcup': 1,     // 专题活动推广卡
        '100505_-_vipentry': 1,     // 会员续费推广卡
        '100505_-_vipicon': 1,      // 会员图标推广
        '100505_-_labelcard': 1,    // 用户任务/装扮/短剧/商城标签卡
        '100505_-_newlvzhou2': 1,   // 绿洲推广
        '100505_-_vipkaitong': 1,   // 会员开通推广
        '100505_-_ttwenzha': 1      // 推广入口
    };

    var COMMENT_AD_TYPES = { 1: 1, 5: 1, 6: 1, 15: 1, 41: 1 };
    var COMMENT_AD_TAGS = {
        '广告': 1,
        '荐读': 1,
        '评论总结': 1,
        '推荐': 1,
        '相关内容': 1,
        '相关评论': 1,
        '相关推荐': 1,
        '热推': 1
    };

    function isAdContainer(v) {
        if (!isObj(v)) return false;
        if (v.ad_id || v.is_ad === true || v.is_ad === 1 || v.is_ad === '1') return true;
        if (v.type === 'ad' || v.type === 1) return true;
        if (v.promotion) return true;
        return false;
    }

    function hasPromotion(o) {
        return !!(isObj(o) && isFilled(o.promotion));
    }

    function isAd(o) {
        if (!isObj(o)) return false;

        if (o.is_ad === true || o.is_ad === 1 || o.is_ad === '1') return true;
        if (o.isAd === true || o.isAd === 1) return true;
        if (o.ad_state === true || o.ad_state === 1 || o.ad_state === '1') return true;
        if (o.mblogtype === 1 || o.mblogtype === '1') return true;
        if (o.readtimetype === 'adMblog') return true;

        var mat = o.ads_material_info || o.adsMaterialInfo;
        if (isObj(mat) && (mat.is_ads === true || mat.is_ads === 1)) return true;

        var mt = o.mblogtypename || o.mblogtypename_v2 || '';
        if (typeof mt === 'string' && (mt.indexOf('广告') !== -1 || mt.indexOf('热推') !== -1 || mt.indexOf('推广') !== -1)) return true;
        if (typeof o.adType === 'string' && (o.adType.indexOf('广告') !== -1 || o.adType.indexOf('热推') !== -1)) return true;
        if (typeof o.ad_type === 'string' && (o.ad_type.indexOf('广告') !== -1 || o.ad_type.indexOf('热推') !== -1)) return true;

        if (isObj(o.promotion)) {
            var ptype = String(o.promotion.type || '');
            if (ptype.indexOf('ad') !== -1 || ptype === 'promotion') return true;
            if (o.promotion.recommend === '广告' || o.promotion.recommend === '热推' || o.promotion.recommend === '推广') return true;
            if (o.promotion.adid || o.promotion.monitor_url) return true;
        }
        if (o.ad_id && (o.ad_type || o.adType || o.ad_mark)) return true;
        if (o.commentAdType) return true;
        if (isFilled(o.ad_info) || isFilled(o.adInfo) || isFilled(o.ad_tag) || isFilled(o.ad_mark) || isFilled(o.ad_struct)) return true;
        if (isAdContainer(o.ad) || isAdContainer(o.ads) || isAdContainer(o.advertise) || isAdContainer(o.promotions)) return true;

        if (isObj(o.content_auth_info)) {
            var authTitle = String(o.content_auth_info.content_auth_title || '');
            if (authTitle.indexOf('广告') !== -1) return true;
        }

        if (typeof o.itemid === 'string' && AD_ITEMID_RE.test(o.itemid)) return true;
        if (typeof o.itemId === 'string' && AD_ITEMID_RE.test(o.itemId)) return true;

        if (isObj(o.actionlog)) {
            if (o.actionlog.source === 'ad') return true;
            if (typeof o.actionlog.ext === 'string' && (
                o.actionlog.ext.indexOf('ads_word') !== -1 ||
                o.actionlog.ext.indexOf('0_UVEAD') !== -1 ||
                o.actionlog.ext.indexOf('creative_ad_label') !== -1
            )) return true;
        }
        if (isObj(o.page_info) && isObj(o.page_info.actionlog) && o.page_info.actionlog.source === 'ad') return true;

        if (o.category === 'group' && o.trend_name && hasKey(AD_TREND_NAMES, o.trend_name)) return true;

        // 商业图片直连（kadmimage.biz.weibo.com / adimg.uve.weibo.com / simg.s.weibo.com/ads/）
        if (typeof o.pic === 'string' && AD_URL_RE.test(o.pic)) return true;
        if (typeof o.icon === 'string' && AD_URL_RE.test(o.icon)) return true;

        return false;
    }

    function isCardAd(o) {
        if (!isObj(o)) return false;
        var ct = o.card_type;
        // 118: 横幅广告卡; 89: 商品/信息流推广卡; 196: 商业活动专题 banner; 226: 开启个性化推荐提示卡
        if (ct === 118 || ct === 89) return true;
        if (CLEAN_FINDER_ADS && ct === 226) return true;
        if (typeof ct !== 'undefined' && hasPromotion(o)) return true;
        // 检查 card_type=196 / 19 是否包含商业外链或 biz.weibo.com 图片
        if (ct === 196 || ct === 19) {
            if (containsCommercialAsset(o)) return true;
        }
        return false;
    }

    function containsCommercialAsset(o) {
        try {
            var s = JSON.stringify(o);
            if (s.indexOf('kadmimage.biz.weibo.com') !== -1) return true;
            if (s.indexOf('0_UVEAD') !== -1 || s.indexOf('creative_ad_label') !== -1) return true;
            if (s.indexOf('pro.m.jd.com') !== -1 || s.indexOf('member.icoke.cn') !== -1) return true;
            if (s.indexOf('videoalbum.e.weibo.com/lottery') !== -1) return true;
            if (s.indexOf('stock.weibo.cn/finder/ad') !== -1) return true;
            if (s.indexOf('simg.s.weibo.com/ads/') !== -1) return true;
        } catch (e) {}
        return false;
    }

    function isAdNode(o) {
        if (!isObj(o)) return false;
        if (isAd(o) || isCardAd(o)) return true;

        var d = o.data;
        if (isObj(d)) {
            if (isAd(d) || isCardAd(d)) return true;
            if (d.mblog && isAd(d.mblog)) return true;
        }
        if (o.mblog && isAd(o.mblog)) return true;
        if (o.status && isAd(o.status)) return true;
        if (o.category === 'group' && o.trend_name && hasKey(AD_TREND_NAMES, o.trend_name)) return true;
        return false;
    }

    // ─── 正文内附属商业挂件清理 ─────────────────────────────────────────────────
    function stripAdWidgets(o) {
        if (!isObj(o)) return 0;
        var n = 0;
        if (o.semantic_brand_params) { delete o.semantic_brand_params; n++; }
        if (o.ad_tag_nature) { delete o.ad_tag_nature; n++; }
        if (o.page_alerts) { delete o.page_alerts; n++; }
        if (o.floating_window) { delete o.floating_window; n++; }
        if (o.floating_windows) { delete o.floating_windows; n++; }

        var ext = o.extend_info || o.extendInfo;
        if (isObj(ext)) {
            if (ext.shopwindow_cards) { delete ext.shopwindow_cards; n++; }
            if (ext.ad_semantic_brand) { delete ext.ad_semantic_brand; n++; }
        }
        // 清理微博正文中挂在 common_struct 里的商品/推广入口（保留投票、话题等非商业组件）
        if (isArr(o.common_struct)) {
            for (var i = o.common_struct.length - 1; i >= 0; i--) {
                var cs = o.common_struct[i];
                if (isObj(cs) && (
                    cs.name === '商品' ||
                    (typeof cs.url === 'string' && (cs.url.indexOf('shop.') !== -1 || cs.url.indexOf('biz.weibo') !== -1 || cs.url.indexOf('ad.') !== -1)) ||
                    (isObj(cs.actionlog) && cs.actionlog.source === 'ad')
                )) {
                    o.common_struct.splice(i, 1);
                    n++;
                }
            }
        }
        return n;
    }

    var AD_CONTAINERS = [
        'ad', 'ads', 'advertises', 'advertise', 'ad_cards', 'promotion_ads',
        'comment_ad', 'comment_ads', 'top_ad', 'top_ads', 'hot_ad', 'hot_ads',
        'ad_banner', 'banner_ad', 'feed_ad', 'feed_ad_arr', 'screen_ad',
        'floating_ad', 'ad_floating'
    ];

    function emptyAdContainers(o) {
        var n = 0;
        for (var i = 0; i < AD_CONTAINERS.length; i++) {
            var k = AD_CONTAINERS[i];
            if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
            var v = o[k];
            if (isArr(v) && v.length) { n += v.length; o[k] = []; }
            else if (isObj(v) && isFilled(v)) { delete o[k]; n++; }
        }
        return n;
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
                if (isAdNode(node[i])) {
                    node.splice(i, 1);
                    removed++;
                } else {
                    removed += purge(node[i], depth + 1);
                }
            }
            return removed;
        }

        removed += stripAdWidgets(node);
        removed += emptyAdContainers(node);

        for (var k in node) {
            if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
            var v = node[k];
            if (v && typeof v === 'object') removed += purge(v, depth + 1);
        }
        return removed;
    }

    // ─── 各接口专项处理器 ───────────────────────────────────────────────────────
    function filterItems(items) {
        var removed = 0;
        for (var i = items.length - 1; i >= 0; i--) {
            var it = items[i];
            if (!isObj(it)) continue;
            var d = it.data;
            if (isAdNode(it)) { items.splice(i, 1); removed++; continue; }
            if (it.category === 'card' && isObj(d) && isCardAd(d)) { items.splice(i, 1); removed++; continue; }
            if (isObj(d) && it.category === 'feed') removed += stripAdWidgets(d);
            if (isArr(it.items)) {
                removed += filterItems(it.items);
                if (it.category === 'group' && it.items.length === 0 && it.item_category === 'trend') {
                    items.splice(i, 1);
                    removed++;
                }
            }
        }
        return removed;
    }

    function filterCards(cards) {
        var removed = 0;
        for (var i = cards.length - 1; i >= 0; i--) {
            var c = cards[i];
            if (!isObj(c)) continue;
            if (dropCard(c)) { cards.splice(i, 1); removed++; continue; }
            if (isArr(c.card_group)) removed += filterCardGroup(c.card_group);
            if (isArr(c.group)) removed += filterCardGroup(c.group);
            if (c.mblog) removed += stripAdWidgets(c.mblog);
        }
        return removed;
    }

    function filterCardGroup(group) {
        var removed = 0;
        for (var i = group.length - 1; i >= 0; i--) {
            var item = group[i];
            if (!isObj(item)) continue;
            if (dropCard(item) || isAdNode(item) || hasPromotion(item)) {
                group.splice(i, 1);
                removed++;
                continue;
            }
            if (isArr(item.card_group)) removed += filterCardGroup(item.card_group);
            if (isArr(item.group)) removed += filterCardGroup(item.group);
        }
        return removed;
    }

    function dropCard(c) {
        var t = c.card_type;
        if (isCardAd(c)) return true;
        if (t === 42 && (c.desc === '可能感兴趣的人' || c.desc === '相关推荐')) return true;
        if (t === 9 && isAd(c.mblog)) return true;
        if (CLEAN_FINDER_ADS && typeof c.pic === 'string' && /_img_search_stick/.test(c.pic)) return true;
        return false;
    }

    // 1. 传统 timeline
    function handleTimeline(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.statuses)) {
            for (var i = obj.statuses.length - 1; i >= 0; i--) {
                if (isAdNode(obj.statuses[i])) { obj.statuses.splice(i, 1); removed++; }
                else removed += stripAdWidgets(obj.statuses[i]);
            }
        }
        if (isArr(obj.trends)) {
            for (var j = obj.trends.length - 1; j >= 0; j--) {
                if (isAdNode(obj.trends[j])) { obj.trends.splice(j, 1); removed++; }
            }
        }
        if (typeof obj.num === 'number' && typeof obj.original_num === 'number' && obj.num !== obj.original_num) {
            obj.num = obj.original_num;
            changed = true;
        }
        return removed;
    }

    // 2. 新版容器信息流（statuses/container_timeline*、search/container_*、profile/container_timeline 等）
    function handleItems(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.items)) removed += filterItems(obj.items);
        if (isArr(obj.messages)) {
            for (var i = obj.messages.length - 1; i >= 0; i--) {
                var m = obj.messages[i];
                if (isObj(m) && (m.isrecommend === true || m.isrecommend === 1)) {
                    obj.messages.splice(i, 1);
                    removed++;
                }
            }
        }
        if (isObj(obj.loadedInfo)) {
            if (obj.loadedInfo.redPacketInfo) { delete obj.loadedInfo.redPacketInfo; removed++; }
            if (obj.loadedInfo.floating) { delete obj.loadedInfo.floating; removed++; }
        }
        return removed;
    }

    // 3. 新版正文页 container_detail（原模块缺少专用 handler！）
    function handleContainerDetail(obj) {
        var removed = purge(obj, 0);
        if (isObj(obj.pageHeader) && isObj(obj.pageHeader.data) && isArr(obj.pageHeader.data.items)) {
            var hItems = obj.pageHeader.data.items;
            for (var i = hItems.length - 1; i >= 0; i--) {
                var it = hItems[i];
                if (!isObj(it)) continue;
                var d = it.data;
                if (isAdNode(it)) { hItems.splice(i, 1); removed++; continue; }
                // 清理正文下方「大家都在搜」(card_type=248, itemid=top_searching) 等推广卡
                if (CLEAN_DETAIL_EXTRA && it.category === 'card' && isObj(d) && (
                    d.itemid === 'top_searching' || d.card_type === 248 || d.card_type === 118 || d.card_type === 236
                )) {
                    hItems.splice(i, 1);
                    removed++;
                }
            }
        }
        if (isObj(obj.detailInfo)) {
            if (isObj(obj.detailInfo.status)) removed += stripAdWidgets(obj.detailInfo.status);
            if (isObj(obj.detailInfo.extend) && obj.detailInfo.extend.trend) {
                delete obj.detailInfo.extend.trend;
                removed++;
            }
        }
        if (obj.floating) { delete obj.floating; removed++; }
        return removed;
    }

    // 4. 新版评论流 container_detail_comment（原模块缺少专用 handler！）
    function handleContainerDetailComment(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.items)) {
            for (var i = obj.items.length - 1; i >= 0; i--) {
                var it = obj.items[i];
                if (!isObj(it)) continue;
                var d = it.data;
                if (isAdNode(it)) { obj.items.splice(i, 1); removed++; continue; }
                // 新版评论流插入卡片：wbox 广告/AI 总结卡 (card_type=236)、相关推荐/热推卡片
                if (it.category === 'card' && isObj(d)) {
                    if (d.card_type === 118 || d.card_type === 89 || hasPromotion(d)) {
                        obj.items.splice(i, 1);
                        removed++;
                        continue;
                    }
                    if (CLEAN_DETAIL_EXTRA && (
                        d.readtimetype === 'ai_summary_entrance' ||
                        d.itemid === 'ai_summary_entrance_real_show' ||
                        d.card_type === 236
                    )) {
                        obj.items.splice(i, 1);
                        removed++;
                        continue;
                    }
                }
                // 评论流里的推广/相关内容分隔项
                if (it.type === 'comment_ad' || it.type === 'related_content' || it.type === 'recommend_tip') {
                    obj.items.splice(i, 1);
                    removed++;
                    continue;
                }
                if (isObj(d)) {
                    var t = Number(d.type);
                    var tag = d.adType || d.ad_type;
                    if (hasKey(COMMENT_AD_TYPES, t) || hasKey(COMMENT_AD_TAGS, tag)) {
                        obj.items.splice(i, 1);
                        removed++;
                    }
                }
            }
        }
        if (obj.recommend_max_id) { obj.recommend_max_id = 0; changed = true; }
        return removed;
    }

    // 5. 旧版评论流 comments/build_comments
    function handleComments(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.datas)) removed += dropAdCommentItems(obj.datas);
        if (isArr(obj.root_comments)) removed += dropAdCommentItems(obj.root_comments);
        if (obj.recommend_max_id) { obj.recommend_max_id = 0; changed = true; }
        if (isObj(obj.top_hot_structs) && isObj(obj.top_hot_structs.call_back_struct)) {
            var next = Number(obj.top_hot_structs.call_back_struct.max_id);
            if (!obj.max_id && isFinite(next) && next > 0) obj.max_id = next;
            delete obj.top_hot_structs;
            removed++;
        }
        return removed;
    }

    function dropAdCommentItems(list) {
        var removed = 0;
        for (var i = list.length - 1; i >= 0; i--) {
            var it = list[i];
            if (!isObj(it)) continue;
            var t = Number(it.type);
            var tag = it.adType || it.ad_type;
            if (hasKey(COMMENT_AD_TYPES, t) || hasKey(COMMENT_AD_TAGS, tag) || isAdNode(it)) {
                list.splice(i, 1);
                removed++;
            }
        }
        return removed;
    }

    // 6. 发现页 search/finder 与 finder/finder（含新版 square_remake VIP 广告频道清理！）
    function handleFinder(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.items)) removed += filterItems(obj.items);

        // 发现页头部热搜卡片（header.data.items）
        if (isObj(obj.header) && isObj(obj.header.data) && isArr(obj.header.data.items)) {
            removed += filterItems(obj.header.data.items);
        }

        // 发现页频道栏（channelInfo.channels）：清理广告/VIP 专题频道 + 清理各频道 preload payload 里的广告
        if (isObj(obj.channelInfo) && isArr(obj.channelInfo.channels)) {
            var chs = obj.channelInfo.channels;
            for (var i = chs.length - 1; i >= 0; i--) {
                var ch = chs[i];
                if (!isObj(ch)) continue;
                if (CLEAN_FINDER_ADS && isFinderAdChannel(ch)) {
                    chs.splice(i, 1);
                    removed++;
                    continue;
                }
                if (isObj(ch.payload) && isArr(ch.payload.items)) {
                    removed += filterItems(ch.payload.items);
                }
            }
        }
        return removed;
    }

    function isFinderAdChannel(ch) {
        var scheme = String(ch.scheme || '');
        var fid = String(ch.fid || ch.flowId || ch.pageId || '');
        if (scheme.indexOf('VIP%E9%A1%B5') !== -1 || fid.indexOf('VIP%E9%A1%B5') !== -1) return true;
        if (scheme.indexOf('heroProduct') !== -1 || fid.indexOf('heroProduct') !== -1) return true;
        try {
            var s = JSON.stringify(ch);
            if (s.indexOf('simg.s.weibo.com/ads/') !== -1) return true;
        } catch (e) {}
        return false;
    }

    // 7. 「我的」页 profile/me（支持新版 WBStreamMytabCacheV3 瀑布流卡片）
    function handleProfileMe(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.cards)) removed += filterCards(obj.cards);
        if (isArr(obj.items)) {
            for (var i = obj.items.length - 1; i >= 0; i--) {
                var it = obj.items[i];
                if (!isObj(it)) continue;
                if (isAdNode(it)) { obj.items.splice(i, 1); removed++; continue; }
                if (CLEAN_PROFILE_ME) {
                    var iid = it.itemId || it.itemid || (isObj(it.data) && (it.data.itemid || it.data.itemId)) || '';
                    if (iid && hasKey(PROFILE_ME_DROP_IDS, iid)) {
                        obj.items.splice(i, 1);
                        removed++;
                        continue;
                    }
                    // card_type=236 wbox 多标签任务/装扮/商城卡片（不含核心功能）
                    if (it.category === 'card' && isObj(it.data) && it.data.card_type === 236) {
                        obj.items.splice(i, 1);
                        removed++;
                        continue;
                    }
                    // profileme_mine 头部 VIP 过期促销横幅（保留个人头像/粉丝/关注数据）
                    if (iid === 'profileme_mine' && isObj(it.header)) {
                        if (it.header.vipView) { delete it.header.vipView; removed++; }
                        if (it.header.vipCenter) { delete it.header.vipCenter; removed++; }
                        if (it.header.vipBanner) { delete it.header.vipBanner; removed++; }
                    }
                }
            }
        }
        if (CLEAN_PROFILE_ME && obj.vipHeaderBgImage) {
            delete obj.vipHeaderBgImage;
            removed++;
        }
        return removed;
    }

    // 8. 通用卡片页 cardlist / searchall / page
    function handleCards(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.cards)) removed += filterCards(obj.cards);
        if (isArr(obj.items)) removed += filterItems(obj.items);
        return removed;
    }

    // 9. flowpage / flowlist
    function handleFlowPage(obj) {
        var removed = purge(obj, 0);
        if (!isArr(obj.items)) return removed;
        for (var i = obj.items.length - 1; i >= 0; i--) {
            var it = obj.items[i];
            if (!isObj(it)) continue;
            var d = it.data;
            if (isObj(d) && d.itemid === 'hot-search-push-notice') { obj.items.splice(i, 1); removed++; continue; }
            if (isAdNode(it) || hasPromotion(it) || hasPromotion(d)) { obj.items.splice(i, 1); removed++; continue; }
            if (isArr(it.items)) {
                for (var j = it.items.length - 1; j >= 0; j--) {
                    var x = it.items[j];
                    if (!isObj(x)) continue;
                    var xd = x.data;
                    var pinned = isObj(xd) && /_img_search_stick/.test(String(xd.pic || ''));
                    if (isAdNode(x) || pinned || hasPromotion(x) || hasPromotion(xd)) {
                        it.items.splice(j, 1);
                        removed++;
                    }
                }
            }
        }
        return removed;
    }

    function handleFlowList(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.items)) removed += filterItems(obj.items);
        return removed;
    }

    // 10. 视频频道与视频流（video/home_channels、video/flow_*、stories/video_stream）
    function handleVideoHomeChannels(obj) {
        var removed = purge(obj, 0);
        if (isObj(obj.loadedInfo) && obj.loadedInfo.redPacketInfo) {
            delete obj.loadedInfo.redPacketInfo;
            removed++;
        }
        return removed;
    }

    function handleVideoStream(obj) {
        var removed = purge(obj, 0);
        if (isArr(obj.segments)) {
            for (var i = obj.segments.length - 1; i >= 0; i--) {
                var s = obj.segments[i];
                if (isObj(s) && (s.is_ad === true || s.is_ad === 1 || isAdNode(s))) {
                    obj.segments.splice(i, 1);
                    removed++;
                }
            }
        }
        if (isArr(obj.items)) removed += filterItems(obj.items);
        if (isArr(obj.statuses)) {
            for (var j = obj.statuses.length - 1; j >= 0; j--) {
                if (isAdNode(obj.statuses[j])) { obj.statuses.splice(j, 1); removed++; }
            }
        }
        return removed;
    }

    // 11. push/daily 日常配置下发（实测发现含 ug_adv、ug_red_packet_lottie_config、ad_reorder_config_v1、floating 等）
    function handlePushDaily(obj) {
        var removed = purge(obj, 0);
        var dropKeys = [
            'ug_adv',
            'ug_red_packet_lottie_config',
            'ad_reorder_config_v1',
            'floating_windows_net_config',
            'floating_window_force_show',
            'publish_lead_conf',
            'video_rp_fid',
            'video_rp_uicode'
        ];
        for (var i = 0; i < dropKeys.length; i++) {
            var k = dropKeys[i];
            if (Object.prototype.hasOwnProperty.call(obj, k)) {
                delete obj[k];
                removed++;
            }
        }
        return removed;
    }

    // 12. 其余独立小接口
    function handleExtend(obj) {
        var removed = purge(obj, 0);
        if (obj.trend) { delete obj.trend; removed++; }
        return removed;
    }

    function handleUnreadCount(obj) {
        if (isObj(obj.video) && isFilled(obj.video)) {
            obj.video = {};
            changed = true;
            return 1;
        }
        return 0;
    }

    function handlePhotoInfo(obj) {
        var removed = purge(obj, 0);
        if (Object.prototype.hasOwnProperty.call(obj, 'ad_params')) {
            delete obj.ad_params;
            removed++;
        }
        return removed;
    }

    function clearField(obj, key, emptyVal) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) return 0;
        var v = obj[key];
        var n = isArr(v) ? v.length : (isFilled(v) ? 1 : 0);
        if (n > 0) {
            obj[key] = isArr(v) ? [] : emptyVal;
            changed = true;
        }
        return n;
    }

    // ─── 路由分发 ───────────────────────────────────────────────────────────────
    var TIMELINE_ROUTES = {
        'statuses/friends_timeline': 1,
        'statuses/friends/timeline': 1,
        'statuses/unread_friends_timeline': 1,
        'statuses/unread': 1,
        'statuses/video_timeline': 1,
        'statuses/video_mixtimeline': 1,
        'statuses/unread_hot_timeline': 1,
        'groups/timeline': 1,
        'fangle/timeline': 1,
        'profile/statuses': 1,
        'video/tiny_stream_video_list': 1
    };

    var CARD_ROUTES = {
        'cardlist': 1,
        'searchall': 1,
        'page': 1
    };

    function pickHandler(route) {
        if (route === 'statuses/container_detail') return handleContainerDetail;
        if (route === 'statuses/container_detail_comment') return handleContainerDetailComment;
        if (route === 'comments/build_comments' || route === 'comments/pic/build_comments') return handleComments;
        if (route === 'search/finder' || route === 'finder/finder') return handleFinder;
        if (route === 'profile/me') return handleProfileMe;
        if (route === 'flowpage') return handleFlowPage;
        if (route === 'flowlist') return handleFlowList;
        if (route === 'push/daily') return handlePushDaily;
        if (route === 'statuses/extend') return handleExtend;
        if (route === 'remind/unread_count') return handleUnreadCount;
        if (route === 'photo/info') return handlePhotoInfo;
        if (route === 'video/home_channels') return handleVideoHomeChannels;
        if (route === 'stories/video_stream' ||
            route.indexOf('video/flow_') === 0 ||
            route.indexOf('video/tiny_stream') === 0 ||
            route === 'video/detail_frame') return handleVideoStream;
        if (route === 'statuses/positives/get') return function (o) { return clearField(o, 'datas', []); };
        if (route === 'photo/recommend_list' || route === '!/photos/pic_recommend_status') return function (o) { return clearField(o, 'data', {}); };
        if (route === 'stories/home_list') return function (o) { return clearField(o, 'story_list', []); };
        if (route === 'service/picfeed' || route === 'live/media_homelist') return function (o) { return clearField(o, 'data', []); };

        if (route.indexOf('statuses/container_timeline') === 0 ||
            route.indexOf('search/container_timeline') === 0 ||
            route.indexOf('search/container_discover') === 0 ||
            route.indexOf('profile/container_timeline') === 0 ||
            route.indexOf('messageflow/notice') === 0) {
            return handleItems;
        }

        if (hasKey(CARD_ROUTES, route)) return handleCards;
        if (hasKey(TIMELINE_ROUTES, route)) return handleTimeline;
        return null;
    }

    // ─── 主流程 ─────────────────────────────────────────────────────────────────
    function main() {
        var req = (typeof $request !== 'undefined' && $request) ? $request : null;
        var res = (typeof $response !== 'undefined' && $response) ? $response : null;
        if (!res) { finish({}); return; }

        var url = (req && typeof req.url === 'string') ? req.url : '';
        var info = routeOf(url);

        // 开屏实时 / 预加载 / SDK 广告配置接口：直接返回空结构（无需解析大 multipart 响应）
        if (info.host.indexOf('.uve.weibo.com') !== -1) {
            if (info.path.indexOf('/v3/ad/realtime') !== -1 || info.path.indexOf('/v2/ad/preload') !== -1) {
                log('block uve realtime/preload: ' + info.host + info.path);
                finish({
                    status: 200,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    body: '{"code":200,"ads":[]}'
                });
                return;
            }
            if (info.path.indexOf('/interface/sdk/sdkad.php') !== -1 || info.path.indexOf('/wbapplua/wbpullad') !== -1) {
                log('block uve sdkad/lua: ' + info.host + info.path);
                finish({
                    status: 200,
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    body: '{}'
                });
                return;
            }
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

            var handler = pickHandler(info.route);
            var removed = handler ? (handler(obj) || 0) : purge(obj, 0);

            if (aborted || Date.now() > deadline) {
                log('aborted on ' + info.route);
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
                log('cleaned ' + info.route + ' removed=' + removed + ' bytes=' + raw.length + '->' + out.length);
                finish({ body: out });
            }
        } catch (e) {
            log('err on ' + info.route + ': ' + e);
            finish({});
        }
    }

    try {
        main();
    } catch (e) {
        finish({});
    }
})();
