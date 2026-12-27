import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { starterText } from '../src/web/voiceSkins/inkStarterText.js';
import type { Plugin } from 'vite';

/**
 * High-frequency Chinese characters used in live whiteboard teaching, math,
 * software architecture, diagrams, directions, colors, and everyday conversation.
 * Bundled into /ink-data/common.json so first-turn stroke-by-stroke writing never waits
 * on scattered hash buckets.
 */
const COMMON_WHITEBOARD_HANZI = [
  ...starterText.zh,
  '的一是不了人我在有他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生自会那后能对着事其里所去行过家十用发天如然作方成者多日都三小军二无同么经法当起与好看学进种将还分此心前面又定见只主没公从',
  '一二三四五六七八九十百千万亿零两半双单全共总每各某几多少大小长短高低宽窄厚薄轻重快慢远近早晚新旧好坏对错真假正负强弱难易',
  '上下左右前后内外里边旁间中顶底角心点线面体圆方框图画笔纸板书字词句段篇页卷册表列行格栏区模块层节点链路网树枝叶根干',
  '起点终点入口出口输入输出开始结束步骤过程流程方向箭头连线连接标注标记说明备注总结核心重点关键问题方案对比选择决定建议结论',
  '函数图像曲线直线斜率切线极值零点交点坐标轴原点象限周期振幅频率相位正弦余弦正切对数指数幂次平方立方开方根号导数积分微分极限概率统计均值方差矩阵向量集合区间定义域值域',
  '系统架构服务接口前端后端客户端网关路由代理缓存队列消息存储数据库引擎模型任务调度状态事件日志监控测试构建部署发布版本回滚工作区看板卡片列表',
  '红蓝绿黄黑白灰橙紫青深浅明暗高亮加粗变大变小放大缩小移动挪开左移右移上移下移旋转翻转复制粘贴撤销重做删除擦除清空重画修改替换改成换成补充添加增加减少调整优化',
  '太阳月亮星星云雨风雷电山水火木土金石花草树叶果鸟鱼猫狗人头眼耳口鼻手脚心体车船飞机房门窗桌椅杯瓶碗盘书笔灯钟表相机镜头屏幕键盘鼠标手机电脑',
  '因为所以如果那么但是而且或者虽然但是先然后接着最后第一第二第三第四比如例如也就是说换句话说其实主要核心原因结果影响目标需求设计实现验证'
].join('');

export const HANZI_BUCKET_NOTICE =
  'Hanzi Writer Data 2.0.1 (Make Me a Hanzi, Copyright (C) 1999 Arphic Technology Co., Ltd.). Modified 2026-12-23 by InkVoice: extracted stroke medians and partitioned into hash buckets; distributed under ARPHICPL.TXT (/ink-data/ARPHICPL.TXT).';

export function buildInkLicensesManifest(): string {
  return JSON.stringify(
    {
      product: 'InkVoice',
      license: 'MIT',
      copyright: 'Copyright (c) 2026 zhaoxiao',
      thirdPartyAssets: [
        {
          id: 'excalifont',
          name: 'Excalifont',
          package: 'excalifont@1.0.0',
          license: 'OFL-1.1',
          copyright: 'Copyright (c) 2024 by Excalidraw. All rights reserved.',
          licenseUrl: '/ink-fonts/OFL.txt'
        },
        {
          id: 'xiaolai',
          name: 'Xiaolai SC (Version 3.11)',
          package: '@chinese-fonts/xiaolai@3.0.0',
          license: 'OFL-1.1',
          wrapperLicense: 'MIT',
          copyright: 'Copyright 2020-2024 LXGW; Copyright 2014 Nozomi Seto (SetoFont)',
          licenseUrl: '/ink-fonts/XIAOLAI-OFL.txt',
          wrapperLicenseUrl: '/ink-fonts/XIAOLAI-WRAPPER-LICENSE.txt'
        },
        {
          id: 'hanzi-writer-data',
          name: 'Hanzi Writer Data',
          package: 'hanzi-writer-data@2.0.1',
          license: 'ARPHICPL.TXT',
          copyright: 'Copyright (C) 1999 Arphic Technology Co., Ltd.',
          modificationNotice: 'Modified 2026-12-23 by InkVoice: extracted stroke medians into hash buckets.',
          licenseUrl: '/ink-data/ARPHICPL.TXT'
        }
      ]
    },
    null,
    2
  );
}

export function resolveInkFontAsset(rootDir: string, file: string): { mime: string; body: Buffer | string } | null {
  if (file === 'fonts.css') {
    const excaliFace = [
      '@font-face {',
      '  font-family: "Excalifont";',
      '  src: url("./Excalifont-Regular.woff2") format("woff2");',
      '  font-style: normal;',
      '  font-weight: 400;',
      '  font-display: swap;',
      '}'
    ].join('\n');
    const xiaolaiCssPath = join(rootDir, 'node_modules/@chinese-fonts/xiaolai/dist/Xiaolai/result.css');
    const xiaolaiCss = existsSync(xiaolaiCssPath)
      ? readFileSync(xiaolaiCssPath, 'utf8')
      : '';
    return { mime: 'text/css; charset=utf-8', body: `${excaliFace}\n${xiaolaiCss}` };
  }
  if (file === 'OFL.txt') {
    const p = join(rootDir, 'node_modules/excalifont/OFL.txt');
    if (existsSync(p)) return { mime: 'text/plain; charset=utf-8', body: readFileSync(p, 'utf8') };
  }
  if (file === 'XIAOLAI-OFL.txt') {
    const p = join(rootDir, 'licenses/XIAOLAI-OFL.txt');
    if (existsSync(p)) return { mime: 'text/plain; charset=utf-8', body: readFileSync(p, 'utf8') };
  }
  if (file === 'XIAOLAI-WRAPPER-LICENSE.txt') {
    const p = join(rootDir, 'node_modules/@chinese-fonts/xiaolai/LICENSE');
    if (existsSync(p)) return { mime: 'text/plain; charset=utf-8', body: readFileSync(p, 'utf8') };
  }
  if (file === 'Excalifont-Regular.woff2') {
    const p = join(rootDir, 'node_modules/excalifont/fonts/Excalifont-Regular.woff2');
    if (existsSync(p)) return { mime: 'font/woff2', body: readFileSync(p) };
  }
  if (/^[a-f0-9]{32}\.woff2$/.test(file)) {
    const p = join(rootDir, 'node_modules/@chinese-fonts/xiaolai/dist/Xiaolai', file);
    if (existsSync(p)) return { mime: 'font/woff2', body: readFileSync(p) };
  }
  return null;
}

const bucketIndexCache = new Map<string, Map<string, string[]>>();

function getHanziBucketIndex(rootDir: string): Map<string, string[]> {
  const existing = bucketIndexCache.get(rootDir);
  if (existing) return existing;
  const dataDir = join(rootDir, 'node_modules/hanzi-writer-data');
  const files = new Map<string, string[]>();
  if (!existsSync(dataDir)) {
    bucketIndexCache.set(rootDir, files);
    return files;
  }
  for (const name of readdirSync(dataDir)) {
    if (!/^.{1}\.json$/u.test(name)) continue;
    const bucket = String(name.codePointAt(0)! % 128);
    if (!files.has(bucket)) files.set(bucket, []);
    files.get(bucket)!.push(name);
  }
  const allNames = [...files.values()].flat();
  const welcomeSet = new Set(starterText.zh.join(''));
  const commonSet = new Set(COMMON_WHITEBOARD_HANZI);
  files.set('welcome', allNames.filter(name => welcomeSet.has(name.slice(0, -5))));
  files.set('common', allNames.filter(name => commonSet.has(name.slice(0, -5))));
  bucketIndexCache.set(rootDir, files);
  return files;
}

export function packHanziBucket(rootDir: string, key: string): string | null {
  const files = getHanziBucketIndex(rootDir);
  const names = files.get(key);
  if (!names) return null;
  const dataDir = join(rootDir, 'node_modules/hanzi-writer-data');
  const data: Record<string, unknown> = {
    notice: HANZI_BUCKET_NOTICE
  };
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(dataDir, name), 'utf8')) as { medians?: unknown };
      if (Array.isArray(parsed.medians)) data[name.slice(0, -5)] = parsed.medians;
    } catch {
      // Skip malformed entry gracefully
    }
  }
  return JSON.stringify(data);
}

export function inkData(options: { includeFontBinaries?: boolean } = {}): Plugin {
  const rootDir = process.cwd();
  const dataDir = join(rootDir, 'node_modules/hanzi-writer-data');
  const files = getHanziBucketIndex(rootDir);
  return {
    name: 'voice-ink-fonts',
    configureServer(server) {
      server.middlewares.use('/ink-licenses.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(buildInkLicensesManifest());
      });
      server.middlewares.use('/ink-data', (req, res, next) => {
        const clean = req.url?.split('?')[0] ?? '';
        if (clean === '/ARPHICPL.TXT') {
          const licensePath = join(dataDir, 'ARPHICPL.TXT');
          if (!existsSync(licensePath)) return next();
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('Cache-Control', 'public, max-age=86400');
          res.end(readFileSync(licensePath, 'utf8'));
          return;
        }
        const key = clean.match(/^\/(\d+|welcome|common)\.json$/)?.[1] ?? '';
        const body = key ? packHanziBucket(rootDir, key) : null;
        if (!body) return next();
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.end(body);
      });
      server.middlewares.use('/ink-fonts', (req, res, next) => {
        const file = req.url?.replace(/^\//, '').split('?')[0] ?? '';
        const asset = resolveInkFontAsset(rootDir, file);
        if (!asset) return next();
        res.setHeader('Content-Type', asset.mime);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.end(asset.body);
      });
    },
    generateBundle() {
      const excalifontOfl = join(rootDir, 'node_modules/excalifont/OFL.txt');
      if (existsSync(excalifontOfl)) {
        this.emitFile({ type: 'asset', fileName: 'ink-fonts/OFL.txt', source: readFileSync(excalifontOfl) });
      }
      const xiaolaiOfl = join(rootDir, 'licenses/XIAOLAI-OFL.txt');
      if (existsSync(xiaolaiOfl)) {
        this.emitFile({ type: 'asset', fileName: 'ink-fonts/XIAOLAI-OFL.txt', source: readFileSync(xiaolaiOfl) });
      }
      const xiaolaiWrapperLicense = join(rootDir, 'node_modules/@chinese-fonts/xiaolai/LICENSE');
      if (existsSync(xiaolaiWrapperLicense)) {
        this.emitFile({
          type: 'asset',
          fileName: 'ink-fonts/XIAOLAI-WRAPPER-LICENSE.txt',
          source: readFileSync(xiaolaiWrapperLicense)
        });
      }
      this.emitFile({
        type: 'asset',
        fileName: 'ink-licenses.json',
        source: buildInkLicensesManifest()
      });
      const licensePath = join(dataDir, 'ARPHICPL.TXT');
      if (existsSync(licensePath)) {
        this.emitFile({ type: 'asset', fileName: 'ink-data/ARPHICPL.TXT', source: readFileSync(licensePath) });
      }
      for (const key of files.keys()) {
        const body = packHanziBucket(rootDir, key);
        if (body) this.emitFile({ type: 'asset', fileName: `ink-data/${key}.json`, source: body });
      }
      if (options.includeFontBinaries) {
        const fontsCss = resolveInkFontAsset(rootDir, 'fonts.css');
        if (fontsCss) this.emitFile({ type: 'asset', fileName: 'ink-fonts/fonts.css', source: fontsCss.body });
        const excaliFont = resolveInkFontAsset(rootDir, 'Excalifont-Regular.woff2');
        if (excaliFont) this.emitFile({ type: 'asset', fileName: 'ink-fonts/Excalifont-Regular.woff2', source: excaliFont.body });
        const xiaolaiDir = join(rootDir, 'node_modules/@chinese-fonts/xiaolai/dist/Xiaolai');
        if (existsSync(xiaolaiDir)) {
          for (const name of readdirSync(xiaolaiDir)) {
            if (!/^[a-f0-9]{32}\.woff2$/.test(name)) continue;
            this.emitFile({ type: 'asset', fileName: `ink-fonts/${name}`, source: readFileSync(join(xiaolaiDir, name)) });
          }
        }
      }
    }
  };
}
