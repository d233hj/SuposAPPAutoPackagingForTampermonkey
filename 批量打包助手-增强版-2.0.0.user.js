// ==UserScript==
// @name         批量打包助手-增强版
// @namespace    http://tampermonkey.net/
// @version      2.0.0
// @description  自动批量点击菜单、全选实体、打包处理，支持手动选择范围和断点续传
// @match        *://10.30.150.2:28080/*
// @grant        GM_notification
// @grant        GM_log
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @run-at       document-end
// ==/UserScript==

(function() {
    'use strict';

    // ==================== 环境检测 ====================
    const isInIframe = window.self !== window.top;

    if (!isInIframe) {
        console.log('[批量打包] 检测到在父页面中运行，将不执行脚本');
        return;
    }

    // ==================== 防止重复加载 ====================
    let unsafeWindow;
    try {
        unsafeWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    } catch (e) {
        unsafeWindow = window;
    }

    if (unsafeWindow.batchPackScriptRunning) {
        console.log('[批量打包] 脚本已在子页面中运行，跳过重复加载');
        return;
    }
    unsafeWindow.batchPackScriptRunning = true;

    // ==================== 配置模块 ====================
    const config = {
        // 选择器配置
        menuSelector: '#ec_module_Tree .level2 > a',
        headerCheckboxSelector: '#ec_module_entity_datatable_checkall_id_checkbox',
        rowCheckboxSelector: '.dt_checkbox',
        buildButtonSelector: '#ec_module_btn_build',

        // 弹窗选择器
        dialogSelector: '.ewc-dialog-blove[isshow="true"]',

        // 弹窗识别
        confirmDialogTitle: '确认',
        progressDialogTitle: '打包状态监控',
        successDialogTitle: '提示',
        errorDialogTitle: '错误',

        // 时间配置（毫秒）
        waitAfterMenuClick: 3000,
        waitAfterCheckboxClick: 1000,
        waitAfterBuildClick: 2000,
        maxPackTime: 20 * 60 * 1000,
        pollingInterval: 1000,

        // 流程控制
        processAllMenus: true,
        maxMenusToProcess: 92,
        maxConsecutiveFailures: 3,

        // 打包选项
        publishType: '推荐方式',

        // 存储配置
        storageKey: 'batch_pack_progress',
        storageKeyMenuNames: 'batch_pack_menu_names',

        // 调试模式
        debugMode: true
    };

    // ==================== 状态管理 ====================
    const state = {
        isProcessing: false,
        stopRequested: false,
        currentMenuIndex: 0,
        processedCount: 0,
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
        startTime: null,
        logs: [],
        panelVisible: true,
        totalMenus: 0,
        menusToProcess: 0,

        // 新增状态
        processingMode: 'new', // 'new': 新任务, 'resume': 恢复任务
        startMenuIndex: 0, // 开始处理的菜单索引（0-based）
        endMenuIndex: 0, // 结束处理的菜单索引（0-based）
        resumeData: null, // 恢复数据
        menuNames: [] // 菜单名称数组，用于恢复时匹配
    };

    // ==================== 存储管理 ====================
    function saveProgressToStorage() {
        if (!state.isProcessing) return;

        const progressData = {
            timestamp: new Date().toISOString(),
            currentMenuIndex: state.currentMenuIndex,
            processedCount: state.processedCount,
            successCount: state.successCount,
            failureCount: state.failureCount,
            startMenuIndex: state.startMenuIndex,
            endMenuIndex: state.endMenuIndex,
            totalMenus: state.totalMenus,
            menuNames: state.menuNames,
            processingMode: state.processingMode,
            startTime: state.startTime ? state.startTime.toISOString() : null
        };

        try {
            GM_setValue(config.storageKey, JSON.stringify(progressData));
            if (config.debugMode) {
                console.log('[存储] 进度已保存', progressData);
            }
        } catch (e) {
            console.error('[存储] 保存进度失败', e);
        }
    }

    function loadProgressFromStorage() {
        try {
            const savedData = GM_getValue(config.storageKey, null);
            if (savedData) {
                const progressData = JSON.parse(savedData);

                // 检查数据是否过期（超过24小时）
                const savedTime = new Date(progressData.timestamp);
                const currentTime = new Date();
                const hoursDiff = (currentTime - savedTime) / (1000 * 60 * 60);

                if (hoursDiff > 24) {
                    console.log('[存储] 进度数据已过期（超过24小时）');
                    clearProgressStorage();
                    return null;
                }

                return progressData;
            }
        } catch (e) {
            console.error('[存储] 加载进度失败', e);
            clearProgressStorage();
        }
        return null;
    }

    function clearProgressStorage() {
        try {
            GM_deleteValue(config.storageKey);
            console.log('[存储] 进度数据已清除');
        } catch (e) {
            console.error('[存储] 清除进度失败', e);
        }
    }

    function saveMenuNamesToStorage(menuNames) {
        try {
            GM_setValue(config.storageKeyMenuNames, JSON.stringify(menuNames));
        } catch (e) {
            console.error('[存储] 保存菜单名称失败', e);
        }
    }

    function loadMenuNamesFromStorage() {
        try {
            const savedNames = GM_getValue(config.storageKeyMenuNames, null);
            if (savedNames) {
                return JSON.parse(savedNames);
            }
        } catch (e) {
            console.error('[存储] 加载菜单名称失败', e);
        }
        return null;
    }

    // ==================== 工具函数模块 ====================

    function wait(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function log(message, type = 'info') {
        const timestamp = new Date().toLocaleTimeString();
        const logEntry = { timestamp, message, type };
        state.logs.push(logEntry);

        console.log(`[批量打包] ${timestamp} ${message}`);
        updateLogDisplay(logEntry);

        // 处理中时自动保存进度
        if (state.isProcessing) {
            saveProgressToStorage();
        }
    }

    function findDialogByTitle(titles) {
        const dialogs = document.querySelectorAll(config.dialogSelector);
        for (const dialog of dialogs) {
            const title = dialog.querySelector('h4')?.textContent?.trim();
            if (titles.includes(title)) {
                return {
                    dialog,
                    title,
                    message: dialog.querySelector('.ewc-dialog-el')?.textContent?.trim() || ''
                };
            }
        }
        return null;
    }

    async function waitForDialogByTitle(title, timeout = 10000) {
        return new Promise((resolve) => {
            const startTime = Date.now();
            function check() {
                const result = findDialogByTitle([title]);
                if (result) resolve(result);
                else if (Date.now() - startTime > timeout) resolve(null);
                else setTimeout(check, 500);
            }
            check();
        });
    }

    async function closeDialog(dialog) {
        if (!dialog) return false;

        const closeButtons = [
            dialog.querySelector('.close'),
            dialog.querySelector('.cui-btn-dialog'),
            dialog.querySelector('.cui-btn-blue-primary')
        ];

        for (const btn of closeButtons) {
            if (btn) {
                btn.click();
                await wait(1000);
                return true;
            }
        }
        return false;
    }

    // ==================== 核心功能模块 ====================

    async function clickMenu(menu) {
        menu.click();
        log(`点击菜单: ${menu.textContent.trim()}`, 'info');
        await wait(config.waitAfterMenuClick);
    }

    async function selectAllEntities() {
        const headerCheckbox = document.querySelector(config.headerCheckboxSelector);
        if (headerCheckbox && !headerCheckbox.checked) {
            headerCheckbox.click();
            await wait(config.waitAfterCheckboxClick);
            log('已全选实体', 'info');
        }
    }

    async function monitorWithDoubleDialog(progressDialog) {
        return new Promise((resolve, reject) => {
            const startTime = Date.now();

            function check() {
                const resultDialog = findDialogByTitle([config.successDialogTitle, config.errorDialogTitle]);

                if (resultDialog) {
                    log(`打包完成: ${resultDialog.title} - ${resultDialog.message}`, 'success');
                    resolve({
                        dialog: resultDialog.dialog,
                        success: resultDialog.title === config.successDialogTitle,
                        message: resultDialog.message
                    });
                    return;
                }

                if (Date.now() - startTime > config.maxPackTime) {
                    reject(new Error('打包超时'));
                    return;
                }

                setTimeout(check, config.pollingInterval);
            }

            check();
        });
    }

    async function processDoubleDialogs(progressDialog, resultDialog) {
        await closeDialog(resultDialog);
        await wait(1000);
        await closeDialog(progressDialog);
    }

    async function handlePackProcess() {
        log('开始打包流程...', 'info');

        const buildBtn = document.querySelector(config.buildButtonSelector);
        if (!buildBtn) throw new Error('打包按钮不存在');
        buildBtn.click();
        await wait(config.waitAfterBuildClick);

        const confirmDialog = await waitForDialogByTitle('确认');
        if (confirmDialog) {
            confirmDialog.dialog.querySelector('.cui-btn-blue-primary')?.click();
            await wait(1000);
        }

        const progressDialog = await waitForDialogByTitle('打包状态监控');
        if (!progressDialog) throw new Error('进度弹窗未出现');

        const result = await monitorWithDoubleDialog(progressDialog.dialog);
        await processDoubleDialogs(progressDialog.dialog, result.dialog);

        return result.success;
    }

    // ==================== 单菜单处理 ====================
    async function processSingleMenu(menu, index, total) {
        const menuName = menu.textContent.trim();
        log(`\n=== 开始处理菜单 ${index + 1}/${total}: ${menuName} ===`, 'info');

        try {
            await clickMenu(menu);
            await selectAllEntities();
            const success = await handlePackProcess();

            if (success) {
                log(`菜单处理成功: ${menuName}`, 'success');
                state.successCount++;
                state.consecutiveFailures = 0;
                return true;
            } else {
                log(`菜单处理失败: ${menuName}`, 'error');
                state.failureCount++;
                state.consecutiveFailures++;
                return false;
            }

        } catch (error) {
            log(`菜单处理异常: ${menuName} - ${error.message}`, 'error');
            state.failureCount++;
            state.consecutiveFailures++;

            if (state.consecutiveFailures >= config.maxConsecutiveFailures) {
                throw new Error(`连续失败${state.consecutiveFailures}次，自动停止`);
            }

            return false;
        } finally {
            state.processedCount++;
            state.currentMenuIndex = index + 1;
            updateProgressDisplay();
        }
    }

    // ==================== 批量控制流程 ====================
    async function batchProcess() {
        if (state.isProcessing) {
            log('已经在处理中', 'warning');
            return;
        }

        state.isProcessing = true;
        state.stopRequested = false;
        state.consecutiveFailures = 0;
        state.startTime = new Date();

        // 获取所有菜单
        const menus = document.querySelectorAll(config.menuSelector);
        state.totalMenus = menus.length;

        // 收集菜单名称
        state.menuNames = Array.from(menus).map(menu => menu.textContent.trim());
        saveMenuNamesToStorage(state.menuNames);

        // 确定处理范围
        let startIndex = 0;
        let endIndex = menus.length - 1;

        if (state.processingMode === 'new') {
            // 新任务：使用用户设置的范围
            startIndex = Math.max(0, Math.min(state.startMenuIndex, menus.length - 1));
            endIndex = Math.max(startIndex, Math.min(state.endMenuIndex, menus.length - 1));

            // 如果用户只设置了开始索引，默认处理到最后一个
            if (state.endMenuIndex === 0 && state.startMenuIndex > 0) {
                endIndex = menus.length - 1;
            }

            state.currentMenuIndex = startIndex;
            state.processedCount = 0;
            state.successCount = 0;
            state.failureCount = 0;
        } else if (state.processingMode === 'resume' && state.resumeData) {
            // 恢复任务：从恢复数据中获取
            const resumeData = state.resumeData;
            startIndex = resumeData.currentMenuIndex;
            endIndex = resumeData.endMenuIndex || menus.length - 1;

            // 检查菜单是否发生变化
            if (resumeData.menuNames && resumeData.menuNames.length > 0) {
                const currentNames = state.menuNames;
                const savedNames = resumeData.menuNames;

                // 简单比较前几个菜单名称是否匹配
                const checkCount = Math.min(5, savedNames.length, currentNames.length);
                let match = true;
                for (let i = 0; i < checkCount; i++) {
                    if (savedNames[i] !== currentNames[i]) {
                        match = false;
                        break;
                    }
                }

                if (!match) {
                    log('警告：页面菜单结构可能已发生变化，恢复可能不准确', 'warning');
                }
            }

            state.currentMenuIndex = startIndex;
            state.processedCount = resumeData.processedCount || 0;
            state.successCount = resumeData.successCount || 0;
            state.failureCount = resumeData.failureCount || 0;

            log(`从上次进度恢复: 从第 ${startIndex + 1} 个菜单开始`, 'info');
            log(`上次进度: 已处理 ${state.processedCount}，成功 ${state.successCount}，失败 ${state.failureCount}`, 'info');
        }

        const menusToProcess = endIndex - startIndex + 1;
        state.menusToProcess = menusToProcess;

        log('批量处理开始', 'info');
        log(`开始时间: ${state.startTime.toLocaleString()}`, 'info');
        log(`处理模式: ${state.processingMode === 'resume' ? '恢复任务' : '新任务'}`, 'info');
        log(`处理范围: 第 ${startIndex + 1} 到 ${endIndex + 1} 个菜单，共 ${menusToProcess} 个`, 'info');

        for (let i = startIndex; i <= endIndex; i++) {
            if (state.stopRequested) {
                log('用户请求停止', 'info');
                break;
            }

            const menu = menus[i];
            if (!menu) continue;

            const relativeIndex = i - startIndex + 1;
            await processSingleMenu(menu, i, menus.length);

            // 菜单间等待
            if (i < endIndex) {
                await wait(2000);
            }
        }

        state.isProcessing = false;
        const endTime = new Date();
        const duration = Math.round((endTime - state.startTime) / 1000);

        log('\n=== 批量处理完成 ===', 'info');
        log(`完成时间: ${endTime.toLocaleString()}`, 'info');
        log(`总耗时: ${duration} 秒`, 'info');
        log(`处理总数: ${state.processedCount}`, 'info');
        log(`成功: ${state.successCount}`, 'success');
        log(`失败: ${state.failureCount}`, state.failureCount > 0 ? 'error' : 'info');

        // 清除存储的进度（任务完成）
        if (!state.stopRequested) {
            clearProgressStorage();
        }

        updateProgressDisplay();
        updateControlButtons();
    }

    async function resumeProcess() {
        const savedProgress = loadProgressFromStorage();
        if (!savedProgress) {
            log('没有找到可恢复的进度', 'warning');
            return;
        }

        state.resumeData = savedProgress;
        state.processingMode = 'resume';

        // 确认恢复
        const confirmMsg = `发现上次未完成的进度:\n`
            + `时间: ${new Date(savedProgress.timestamp).toLocaleString()}\n`
            + `进度: 第 ${savedProgress.currentMenuIndex + 1} 个菜单 (共 ${savedProgress.totalMenus} 个)\n`
            + `状态: 已处理 ${savedProgress.processedCount}，成功 ${savedProgress.successCount}，失败 ${savedProgress.failureCount}\n\n`
            + `是否继续上次的进度？`;

        if (window.confirm(confirmMsg)) {
            await batchProcess();
        } else {
            log('用户取消恢复', 'info');
            state.processingMode = 'new';
            state.resumeData = null;
        }
    }

    function stopProcessing() {
        if (state.isProcessing) {
            state.stopRequested = true;
            log('正在停止处理...', 'warning');
        }
    }

    function clearCurrentProgress() {
        if (!state.isProcessing && window.confirm('确定要清除当前保存的进度吗？')) {
            clearProgressStorage();
            log('进度已清除', 'info');
            updateControlButtons();
        }
    }

    // ==================== 用户界面模块 ====================

    function addControlPanel() {
        const existingPanel = document.getElementById('batch-pack-control-panel');
        if (existingPanel) {
            existingPanel.remove();
        }

        const panel = document.createElement('div');
        panel.id = 'batch-pack-control-panel';

        const style = document.createElement('style');
        style.textContent = `
            #batch-pack-control-panel {
                position: fixed;
                top: 10px;
                right: 10px;
                width: 380px;
                background: white;
                border: 2px solid #2196F3;
                border-radius: 8px;
                box-shadow: 0 4px 20px rgba(0,0,0,0.2);
                z-index: 999999;
                font-family: Arial, sans-serif;
                overflow: hidden;
            }

            #batch-pack-control-panel .header {
                background: #2196F3;
                color: white;
                padding: 10px;
                font-weight: bold;
                display: flex;
                justify-content: space-between;
                align-items: center;
                cursor: move;
            }

            #batch-pack-control-panel .header-controls {
                display: flex;
                align-items: center;
                gap: 5px;
            }

            #batch-pack-control-panel .header-btn {
                background: rgba(255,255,255,0.2);
                border: none;
                color: white;
                width: 22px;
                height: 22px;
                border-radius: 3px;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 14px;
                transition: background 0.2s;
            }

            #batch-pack-control-panel .header-btn:hover {
                background: rgba(255,255,255,0.3);
            }

            #batch-pack-control-panel .close-btn {
                background: rgba(255,100,100,0.8);
            }

            #batch-pack-control-panel .close-btn:hover {
                background: rgba(255,100,100,1);
            }

            #batch-pack-control-panel .content {
                padding: 12px;
                max-height: 450px;
                overflow-y: auto;
            }

            #batch-pack-control-panel .config-info {
                background: #f0f8ff;
                padding: 10px;
                border-radius: 6px;
                margin-bottom: 15px;
                border: 1px solid #d0e7ff;
                font-size: 12px;
            }

            #batch-pack-control-panel .config-info div {
                margin: 3px 0;
            }

            #batch-pack-control-panel .config-info strong {
                color: #2196F3;
            }

            #batch-pack-control-panel .range-controls {
                background: #f8f9fa;
                padding: 10px;
                border-radius: 6px;
                margin-bottom: 15px;
                border: 1px solid #e0e0e0;
            }

            #batch-pack-control-panel .range-row {
                display: flex;
                align-items: center;
                margin-bottom: 8px;
            }

            #batch-pack-control-panel .range-label {
                width: 120px;
                font-size: 12px;
                color: #666;
            }

            #batch-pack-control-panel .range-input {
                flex: 1;
                padding: 4px 8px;
                border: 1px solid #ddd;
                border-radius: 4px;
                font-size: 12px;
            }

            #batch-pack-control-panel .range-hint {
                font-size: 11px;
                color: #888;
                margin-top: 4px;
            }

            #batch-pack-control-panel .controls {
                display: flex;
                gap: 8px;
                margin-bottom: 15px;
                flex-wrap: wrap;
            }

            #batch-pack-control-panel button {
                padding: 8px 12px;
                border: none;
                border-radius: 6px;
                cursor: pointer;
                font-weight: bold;
                transition: all 0.3s;
                font-size: 13px;
                flex: 1;
                min-width: 80px;
                color: #000000 !important;
            }

            #batch-pack-control-panel .btn-start {
                background: #4CAF50;
                border: 2px solid #45a049;
            }

            #batch-pack-control-panel .btn-start:hover {
                background: #45a049;
                transform: translateY(-2px);
            }

            #batch-pack-control-panel .btn-resume {
                background: #FF9800;
                border: 2px solid #F57C00;
                color: white !important;
            }

            #batch-pack-control-panel .btn-resume:hover {
                background: #F57C00;
                transform: translateY(-2px);
            }

            #batch-pack-control-panel .btn-stop {
                background: #f44336;
                border: 2px solid #d32f2f;
            }

            #batch-pack-control-panel .btn-stop:hover {
                background: #d32f2f;
                transform: translateY(-2px);
            }

            #batch-pack-control-panel .btn-clear {
                background: #9E9E9E;
                border: 2px solid #757575;
            }

            #batch-pack-control-panel .btn-clear:hover {
                background: #757575;
                transform: translateY(-2px);
            }

            #batch-pack-control-panel .btn-start:disabled,
            #batch-pack-control-panel .btn-resume:disabled,
            #batch-pack-control-panel .btn-stop:disabled,
            #batch-pack-control-panel .btn-clear:disabled {
                opacity: 0.5;
                cursor: not-allowed;
                transform: none !important;
            }

            #batch-pack-control-panel .progress-info {
                background: #f5f5f5;
                padding: 10px;
                border-radius: 6px;
                margin-bottom: 15px;
                font-size: 12px;
                border: 1px solid #e0e0e0;
            }

            #batch-pack-control-panel .progress-info div {
                margin: 3px 0;
                display: flex;
                justify-content: space-between;
            }

            #batch-pack-control-panel .progress-info span {
                font-weight: bold;
                color: #2196F3;
            }

            #batch-pack-control-panel .log-container {
                background: #1e1e1e;
                color: #fff;
                padding: 10px;
                border-radius: 6px;
                max-height: 200px;
                overflow-y: auto;
                font-family: 'Courier New', monospace;
                font-size: 11px;
                border: 1px solid #333;
            }

            #batch-pack-control-panel .log-entry {
                margin-bottom: 4px;
                padding: 4px 6px;
                border-left: 3px solid #666;
                word-break: break-word;
                line-height: 1.4;
            }

            #batch-pack-control-panel .log-info {
                border-left-color: #2196F3;
                background: rgba(33, 150, 243, 0.1);
            }

            #batch-pack-control-panel .log-success {
                border-left-color: #4CAF50;
                background: rgba(76, 175, 80, 0.1);
                color: #8BC34A;
            }

            #batch-pack-control-panel .log-warning {
                border-left-color: #FF9800;
                background: rgba(255, 152, 0, 0.1);
                color: #FFC107;
            }

            #batch-pack-control-panel .log-error {
                border-left-color: #f44336;
                background: rgba(244, 67, 54, 0.1);
                color: #FF5722;
            }

            #batch-pack-control-panel .log-time {
                color: #aaa;
                margin-right: 8px;
                font-size: 10px;
            }
        `;

        document.head.appendChild(style);

        // 面板头部
        const header = document.createElement('div');
        header.className = 'header';
        header.innerHTML = `
            <span>批量打包助手 v2.0</span>
            <div class="header-controls">
                <button class="header-btn close-btn" title="关闭控制面板">×</button>
            </div>
        `;

        // 面板内容
        const content = document.createElement('div');
        content.className = 'content';

        // 配置信息
        const configInfo = document.createElement('div');
        configInfo.className = 'config-info';
        configInfo.innerHTML = `
            <div>检测到: <strong id="total-menus-count">0</strong> 个二级菜单</div>
            <div>处理模式: <strong id="process-mode">新任务</strong></div>
        `;

        // 范围控制
        const rangeControls = document.createElement('div');
        rangeControls.className = 'range-controls';
        rangeControls.innerHTML = `
            <div class="range-row">
                <div class="range-label">开始菜单序号:</div>
                <input type="number" id="start-menu-index" class="range-input" min="1" value="1">
            </div>
            <div class="range-row">
                <div class="range-label">结束菜单序号:</div>
                <input type="number" id="end-menu-index" class="range-input" min="0" value="0" placeholder="0表示最后一个">
            </div>
            <div class="range-hint">提示: 序号从1开始，0表示处理到最后一个菜单</div>
        `;

        // 控制按钮
        const controls = document.createElement('div');
        controls.className = 'controls';
        controls.innerHTML = `
            <button class="btn-start" id="btn-start">开始处理</button>
            <button class="btn-resume" id="btn-resume" disabled>继续上次</button>
            <button class="btn-stop" id="btn-stop" disabled>停止</button>
            <button class="btn-clear" id="btn-clear">清除进度</button>
        `;

        // 进度信息
        const progressInfo = document.createElement('div');
        progressInfo.className = 'progress-info';
        progressInfo.id = 'progress-info';
        progressInfo.innerHTML = `
            <div>处理范围: <span id="range-info">1-0 (自动计算)</span></div>
            <div>当前菜单: <span id="current-menu-index">0</span>/<span id="total-process">0</span></div>
            <div>已处理: <span id="processed-count">0</span></div>
            <div>成功: <span id="success-count">0</span> | 失败: <span id="failure-count">0</span></div>
        `;

        // 日志窗口
        const logContainer = document.createElement('div');
        logContainer.className = 'log-container';
        logContainer.id = 'log-container';

        content.appendChild(configInfo);
        content.appendChild(rangeControls);
        content.appendChild(controls);
        content.appendChild(progressInfo);
        content.appendChild(logContainer);

        panel.appendChild(header);
        panel.appendChild(content);

        document.body.appendChild(panel);

        // ==================== 事件绑定 ====================

        // 开始按钮
        document.getElementById('btn-start').addEventListener('click', () => {
            // 获取用户输入的范围
            const startInput = document.getElementById('start-menu-index');
            const endInput = document.getElementById('end-menu-index');

            let startIndex = parseInt(startInput.value) || 1;
            let endIndex = parseInt(endInput.value) || 0;

            // 验证输入
            startIndex = Math.max(1, startIndex);
            if (endIndex < 0) endIndex = 0;

            // 更新状态
            state.startMenuIndex = startIndex - 1; // 转换为0-based
            state.endMenuIndex = endIndex === 0 ? 0 : endIndex - 1; // 转换为0-based
            state.processingMode = 'new';

            batchProcess().catch(error => {
                log(`批量处理出错: ${error.message}`, 'error');
            });
        });

        // 继续按钮
        document.getElementById('btn-resume').addEventListener('click', () => {
            resumeProcess().catch(error => {
                log(`恢复处理出错: ${error.message}`, 'error');
            });
        });

        // 停止按钮
        document.getElementById('btn-stop').addEventListener('click', stopProcessing);

        // 清除进度按钮
        document.getElementById('btn-clear').addEventListener('click', clearCurrentProgress);

        // 范围输入变化
        document.getElementById('start-menu-index').addEventListener('change', updateRangeDisplay);
        document.getElementById('end-menu-index').addEventListener('change', updateRangeDisplay);

        // 关闭按钮
        const closeBtn = panel.querySelector('.close-btn');
        closeBtn.addEventListener('click', () => {
            panel.style.display = 'none';
            state.panelVisible = false;
            log('控制面板已关闭，刷新页面可重新显示', 'info');
        });

        // 添加拖动功能
        let isDragging = false;
        let dragOffset = { x: 0, y: 0 };

        header.addEventListener('mousedown', startDrag);

        function startDrag(e) {
            if (e.target.classList.contains('header-btn')) {
                return;
            }

            isDragging = true;
            const rect = panel.getBoundingClientRect();
            dragOffset.x = e.clientX - rect.left;
            dragOffset.y = e.clientY - rect.top;

            document.addEventListener('mousemove', onDrag);
            document.addEventListener('mouseup', stopDrag);

            e.preventDefault();
        }

        function onDrag(e) {
            if (!isDragging) return;

            panel.style.left = (e.clientX - dragOffset.x) + 'px';
            panel.style.top = (e.clientY - dragOffset.y) + 'px';
            panel.style.right = 'auto';
        }

        function stopDrag() {
            isDragging = false;
            document.removeEventListener('mousemove', onDrag);
            document.removeEventListener('mouseup', stopDrag);
        }

        // 初始位置
        panel.style.position = 'fixed';
        panel.style.left = 'auto';
        panel.style.top = '20px';
        panel.style.right = '20px';
    }

    function updateRangeDisplay() {
        const startInput = document.getElementById('start-menu-index');
        const endInput = document.getElementById('end-menu-index');
        const rangeInfo = document.getElementById('range-info');

        if (startInput && endInput && rangeInfo) {
            const startIndex = parseInt(startInput.value) || 1;
            let endIndex = parseInt(endInput.value) || 0;

            let rangeText;
            if (endIndex === 0) {
                rangeText = `${startIndex}-最后一个`;
            } else {
                rangeText = `${startIndex}-${endIndex}`;
            }

            rangeInfo.textContent = rangeText;
        }
    }

    function updateProgressDisplay() {
        const progressInfo = document.getElementById('progress-info');
        if (progressInfo) {
            const currentIndex = state.currentMenuIndex + 1;
            const totalProcess = state.menusToProcess;
            const startIndex = state.startMenuIndex + 1;
            let endIndex = state.endMenuIndex === 0 ? '最后一个' : state.endMenuIndex + 1;

            progressInfo.innerHTML = `
                <div>处理范围: <span id="range-info">${startIndex}-${endIndex}</span></div>
                <div>当前菜单: <span id="current-menu-index">${currentIndex}</span>/<span id="total-process">${totalProcess}</span></div>
                <div>已处理: <span id="processed-count">${state.processedCount}</span></div>
                <div>成功: <span id="success-count">${state.successCount}</span> | 失败: <span id="failure-count">${state.failureCount}</span></div>
            `;
        }

        updateControlButtons();
    }

    function updateControlButtons() {
        const startBtn = document.getElementById('btn-start');
        const resumeBtn = document.getElementById('btn-resume');
        const stopBtn = document.getElementById('btn-stop');
        const clearBtn = document.getElementById('btn-clear');

        if (startBtn && resumeBtn && stopBtn && clearBtn) {
            const hasSavedProgress = loadProgressFromStorage() !== null;

            if (state.isProcessing) {
                startBtn.disabled = true;
                resumeBtn.disabled = true;
                stopBtn.disabled = false;
                clearBtn.disabled = true;
            } else {
                startBtn.disabled = false;
                resumeBtn.disabled = !hasSavedProgress;
                stopBtn.disabled = true;
                clearBtn.disabled = !hasSavedProgress;
            }
        }
    }

    function updateLogDisplay(logEntry) {
        const logContainer = document.getElementById('log-container');
        if (logContainer) {
            const logElement = document.createElement('div');
            logElement.className = `log-entry log-${logEntry.type}`;
            logElement.innerHTML = `<span class="log-time">${logEntry.timestamp}</span> ${logEntry.message}`;

            logContainer.appendChild(logElement);
            logContainer.scrollTop = logContainer.scrollHeight;

            const logEntries = logContainer.querySelectorAll('.log-entry');
            if (logEntries.length > 100) {
                logEntries[0].remove();
            }
        }
    }

    // ==================== 初始化 ====================
    function init() {
        if (document.readyState !== 'complete') {
            window.addEventListener('load', init);
            return;
        }

        log('批量打包助手 v2.0 初始化...', 'info');

        const menus = document.querySelectorAll(config.menuSelector);
        if (menus.length === 0) {
            log('未找到菜单元素，等待页面加载...', 'warning');
            setTimeout(init, 1000);
            return;
        }

        state.totalMenus = menus.length;
        state.menuNames = Array.from(menus).map(menu => menu.textContent.trim());

        log(`检测到 ${menus.length} 个二级菜单`, 'info');

        // 检查是否有保存的进度
        const savedProgress = loadProgressFromStorage();
        if (savedProgress) {
            log(`发现上次保存的进度 (${new Date(savedProgress.timestamp).toLocaleString()})`, 'info');
        }

        addControlPanel();
        updateRangeDisplay();
        updateControlButtons();

        // 设置默认范围
        const startInput = document.getElementById('start-menu-index');
        const endInput = document.getElementById('end-menu-index');
        if (startInput && endInput) {
            endInput.value = state.totalMenus;
            updateRangeDisplay();
        }

        log('批量打包助手已就绪，可以设置处理范围并开始批量打包', 'info');
        log('点击"继续上次"按钮可以从上次中断的位置继续处理', 'info');
    }

    setTimeout(init, 2000);

})();