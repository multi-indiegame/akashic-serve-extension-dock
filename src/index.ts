/**
 * akashic serve の画面に出す、Akashic 拡張ライブラリ共通の操作盤置き場。
 *
 * WHY: akashic serve は client.external という拡張の口を用意しており、拡張ライブラリは
 * 自身の裁量で画面に手を入れることができる。一方でどこに何を出すかの取り決めは特に無い。一時的なダイアログならそれで足りるが、ゲーム開発者がいつでも操作できる
 * UI を出したいライブラリは、置き場も他ライブラリとの衝突回避も一から決めることに
 * なる。そこを楽にするため常時出す UI の置き場を 1 か所用意し、各ライブラリは
 * 「縦タブ 1 枚とその中身」だけを登録する。位置・開閉・on/off・見た目はドックが持つ。
 *
 * WHY: akashic serve の評価スコープには require() が無く、プラグインは依存を持たない
 * 1 ファイルでなければならない。したがって各ライブラリはこのパッケージを**バンドルして**
 * 自分の plugin.js に畳み込む。実行時に 1 つのコピーを共有するのではなく、
 * 1 つのページにドックの実装が複数コピー載る。実際に動くのは**先に読み込まれた
 * ドック実装 1 つだけ**で、後から読み込まれたコピーのドック実装は捨てられる
 * （そのコピーが呼ぶ register() は先着のドックに届く）。どの版のドック実装が
 * 生き残るかは決められないので、この API に破壊的変更を入れてはならない。
 * 変更は「省略可能なフィールドを足す」方向のみ。詳細は README の「互換性の約束」。
 */

/**
 * 先着のドック実装を見つけるための置き場。**名前を変えると、旧キーを見るコピーと
 * 新キーを見るコピーがそれぞれドックを立ててページ上にドックが 2 つ並ぶ**ので、
 * 変更しないこと。
 */
const GLOBAL_KEY = "akashicServeExtensionDock";

/** この API の版。フィールドを足すだけの変更では上げない（互換なので） */
export const DOCK_VERSION = 1;

/** ドックごと消すための URL クエリ */
const DISABLE_QUERY = "akashicServeDock";

export interface DockPanelSpec {
    /** 並び順を決める識別子。パッケージ名の末尾を使う（例: "player-ban"） */
    id: string;
    /** 縦タブに出す短い名前 */
    label: string;
    /** パネルの見出し。省略すると label を使う */
    heading?: string;
    /** パネルの中身。開くたびに呼ばれる */
    build: () => HTMLElement;
    /** 閉じたときに呼ばれる。DOM の参照を捨てる用 */
    onClose?: () => void;
    /**
     * 縦タブを出すか。既定 true。
     *
     * WHY: 常時出ている固定要素はコンテンツの動作確認の邪魔になることがあるので、
     * ライブラリ側の事情でタブだけ隠せるようにする。false でも open() では開ける。
     */
    showTab?: boolean;
}

export interface DockHandle {
    open(): void;
    close(): void;
    toggle(): void;
    readonly isOpen: boolean;
}

export interface Dock {
    version: number;
    register(spec: DockPanelSpec): DockHandle;
}

// ------------------------------------------------------------ 共通の見た目

/** style と DOM プロパティをまとめて渡せる createElement */
export const create = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    style: Partial<CSSStyleDeclaration>,
    props: Partial<HTMLElementTagNameMap[K]> = {},
): HTMLElementTagNameMap[K] => {
    const node = Object.assign(document.createElement(tag), props);
    Object.assign(node.style, style);
    return node;
};

/** シリーズで見た目を揃えるボタン。primary は「実行する」側 */
export const button = (label: string, primary: boolean): HTMLButtonElement =>
    create(
        "button",
        {
            font: "inherit",
            fontSize: "15px",
            padding: "5px 16px",
            cursor: "pointer",
            borderRadius: "4px",
            border: primary ? "1px solid #b71c1c" : "1px solid #bbb",
            background: primary ? "#c62828" : "#f4f4f4",
            color: primary ? "#fff" : "#444",
        },
        { type: "button", textContent: label },
    );

// ------------------------------------------------------------------ 本体

interface Entry {
    spec: DockPanelSpec;
    handle: DockHandle;
}

/**
 * ドックを出してよいか。
 *
 * WHY: sandbox.config.js からプラグインへ設定値を渡す口が無いので、URL クエリで切る。
 * 消えるのはタブだけで、ライブラリが自分でパネルを open() する口は残る。
 */
const tabsEnabled = (): boolean => {
    const value = new URLSearchParams(window.location.search).get(
        DISABLE_QUERY,
    );
    return value == null || (value !== "0" && value !== "false");
};

const createDock = (): Dock => {
    const entries: Entry[] = [];
    let openId: string | null = null;
    let panelNode: HTMLElement | null = null;

    /**
     * WHY: akashic serve は画面の上をツールバー、下を devtools が使う。左下や下端に置くと
     * devtools を開いたときに必ず重なる。ゲーム画面は中央寄せなので、右端はどちらとも
     * 競合しない。パネルはタブの左へ開く。
     */
    const root = create(
        "div",
        {
            position: "fixed",
            right: "0",
            top: "50%",
            transform: "translateY(-50%)",
            display: "flex",
            flexFlow: "row nowrap",
            alignItems: "center",
            fontFamily: "sans-serif",
            fontSize: "12px",
            color: "#333",
            zIndex: "6",
        },
        { className: "akashic-serve-dock" },
    );

    /**
     * WHY: タブは縦に積み、列ごと画面の縦中央に置くので、増えると上下へ均等に伸びる。
     * 画面の上端寄りにはツールバー、下端寄りには devtools が居るが、どこからが
     * そうなのかを知る手段は無いので、中央帯に収まる高さで頭打ちにして上下端へ
     * 近づけない。あふれた分はスクロールで出す（画面外に出ると押せなくなるため）。
     *
     * WHY: scrollbarWidth を切るのは、幅 30px ほどのこの列に古典的スクロールバーが
     * 出るとタブの幅がそのぶん削られて読めなくなるため。alignItems を flex-end に
     * しているのは、スクロールバーが出る環境でもタブが引き伸ばされず、右端に
     * 揃ったまま自前の幅を保つようにするため。
     */
    const tabsNode = create(
        "div",
        {
            display: "flex",
            flexFlow: "column nowrap",
            alignItems: "flex-end",
            gap: "4px",
            maxHeight: "75vh",
            overflowY: "auto",
            scrollbarWidth: "none",
        },
        { className: "akashic-serve-dock-tabs" },
    );
    root.append(tabsNode);

    const entryOf = (id: string): Entry | null =>
        entries.filter((e) => e.spec.id === id)[0] ?? null;

    const closePanel = (): void => {
        if (!panelNode) {
            return;
        }
        const closing = openId != null ? entryOf(openId) : null;
        panelNode.remove();
        panelNode = null;
        openId = null;
        closing?.spec.onClose?.();
        renderTabs();
    };

    const openPanel = (id: string): void => {
        const entry = entryOf(id);
        if (!entry || openId === id) {
            return;
        }
        closePanel();
        openId = id;
        panelNode = create(
            "div",
            {
                display: "flex",
                flexFlow: "column nowrap",
                gap: "6px",
                padding: "8px 10px",
                background: "rgba(255, 255, 255, 0.94)",
                border: "1px solid silver",
                borderRight: "none",
                borderRadius: "4px 0 0 4px",
                boxShadow: "0 1px 6px rgba(0, 0, 0, 0.3)",
            },
            { className: `akashic-serve-dock-panel-${id}` },
        );

        const header = create("div", {
            display: "flex",
            alignItems: "center",
            gap: "8px",
        });
        const heading = create(
            "div",
            { flex: "1", fontWeight: "bold", fontSize: "14px", color: "#666" },
            { textContent: entry.spec.heading ?? entry.spec.label },
        );
        const close = create(
            "button",
            {
                font: "inherit",
                fontSize: "14px",
                lineHeight: "1",
                padding: "5px 6px",
                cursor: "pointer",
                border: "1px solid #ccc",
                borderRadius: "2px",
                background: "#f4f4f4",
                color: "#666",
            },
            {
                type: "button",
                className: "akashic-serve-dock-close",
                textContent: "✕",
                title: "閉じる",
            },
        );
        close.addEventListener("click", () => closePanel());
        header.append(heading, close);

        panelNode.append(header, entry.spec.build());
        root.insertBefore(panelNode, tabsNode);
        renderTabs();
    };

    /** 縦タブは id 順に並べる。ライブラリの読み込み順で場所が変わらないように */
    const renderTabs = (): void => {
        tabsNode.textContent = "";
        if (!tabsEnabled()) {
            return;
        }
        const shown = entries
            .filter((e) => e.spec.showTab !== false)
            .sort((a, b) => (a.spec.id < b.spec.id ? -1 : 1));
        for (const entry of shown) {
            const active = entry.spec.id === openId;
            const tab = create(
                "button",
                {
                    writingMode: "vertical-rl",
                    flex: "0 0 auto",
                    font: "inherit",
                    fontSize: "14px",
                    lineHeight: "1",
                    padding: "10px 8px",
                    cursor: "pointer",
                    border: "1px solid #bbb",
                    borderRight: "none",
                    borderRadius: "8px 0 0 8px",
                    background: active ? "#fff" : "#f4f4f4",
                    color: "#444",
                    opacity: active ? "1" : "0.85",
                },
                {
                    type: "button",
                    className: `akashic-serve-dock-tab-${entry.spec.id}`,
                    textContent: entry.spec.label,
                },
            );
            tab.addEventListener("click", () => entry.handle.toggle());
            tabsNode.append(tab);
        }
    };

    return {
        version: DOCK_VERSION,
        register: (spec: DockPanelSpec): DockHandle => {
            const handle: DockHandle = {
                open: () => openPanel(spec.id),
                close: () => {
                    if (openId === spec.id) {
                        closePanel();
                    }
                },
                toggle: () => {
                    if (openId === spec.id) {
                        closePanel();
                    } else {
                        openPanel(spec.id);
                    }
                },
                get isOpen() {
                    return openId === spec.id;
                },
            };
            const existing = entryOf(spec.id);
            if (existing) {
                // WHY: 同じ id が二度登録されるのは、同じライブラリの別版が 2 つ
                // 載った場合。後勝ちにすると、開いているパネルの中身を作った spec と
                // 閉じるときに onClose が呼ばれる spec が別物になり、画面に出ている
                // DOM と後片付けが食い違う。よって先に登録された handle を返す
                return existing.handle;
            }
            entries.push({ spec, handle });
            if (!root.isConnected) {
                document.body.append(root);
            }
            renderTabs();
            return handle;
        },
    };
};

/**
 * このページのドックを得る。無ければ作る。
 *
 * WHY: 先に読み込まれたコピーがドックを作り、後から来たコピーは自分のドック実装を
 * 使わずにそれへ登録する。版は見ず register さえ持っていれば使うのは、古い版の
 * ドック実装が生き残ったページでも新しいライブラリのパネルを出せるようにするため。
 */
export const getDock = (): Dock => {
    const host = window as unknown as { [key: string]: Dock | undefined };
    const existing = host[GLOBAL_KEY];
    if (existing && typeof existing.register === "function") {
        return existing;
    }
    const dock = createDock();
    host[GLOBAL_KEY] = dock;
    return dock;
};
