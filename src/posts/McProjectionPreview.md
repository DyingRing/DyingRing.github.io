---
title: MC 投影 3D 预览演示
date: 2026-12-18
description: 演示如何在文章中嵌入可旋转缩放的 Minecraft 投影（.litematic）预览。
categories: [编程]
tags: [Minecraft, Astro]
draft: false
---

这篇短文用于演示在文章中直接显示 Minecraft 投影文件。下面的预览读取 `public/schematics/fangtang.litematic`芳堂（内饰参考版）-符符角，可以按住拖动旋转、滚轮缩放，并支持触屏操作。

<mc-schematic src="/schematics/fangtang.litematic"></mc-schematic>

也可以嵌入其它投影，例如下面的小屋示例：

<mc-schematic src="/schematics/demo-house.litematic"></mc-schematic>

文章中嵌入投影的写法是：

```html
<mc-schematic src="/schematics/你的投影.litematic"></mc-schematic>
```

把 `.litematic` 文件放进 `public/schematics/`，然后在 Markdown 里使用上面的标签即可。支持 Litematica 的 `.litematic` 格式（gzip NBT），浏览器端直接解析方块与 BlockState，并按 vanilla 原版贴图为每个面贴上真实纹理——不依赖 Minecraft 客户端，读者也无需安装任何贴图包。遇到没有对应纹理的方块会自动回退为近似纯色。
