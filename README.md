# 声研究 Studio (Koe Studio)

Gemini TTS モデルを呼び出し、声のパラメータや演出指示を直感的に編集しながら、ボイスプリセットを作成・保存・聴き比べできるローカルWebクライアントです。

## 主な機能

- **全5種類のGemini TTSモデルに対応**: `gemini-3.8-flash-tts` / `gemini-3.8-flash-lite-tts` / `gemini-3.1-flash-tts-preview` / `gemini-2.5-flash-preview-tts` / `gemini-2.5-pro-preview-tts`（起動時にAPIから利用可能モデルを自動取得）
- **30種類のプリビルドボイス検索＆ワンクリック試聴**: カテゴリ別フィルタ・検索・日本語特徴ラベル付きで全30声から選択可能
- **直感的な声チューニング**:
  - 5軸スライダー（話すテンポ / 声のトーン・明るさ / 声の張り・エネルギー / 抑揚 / マイク距離感）
  - 感情・ムードチップ、話し方の役割（ロール）、アクセント・自由ディレクション
  - Temperature スライダー（送信ON/OFF切替対応）
  - 自動生成された演出プロンプト＆API送信ペイロードの確認・手動上書き
- **1話者 & 2話者対談モード**: 3.8系の `speechMetadata.speaker` と 2.5系のディレクターズ・ノート形式を自動切替
- **ボーカルタグ挿入**: `<short pause>`, `<breath>`, `<sigh>`, `<gasp>`, `<laugh>` などをカーソル位置へワンクリック挿入
- **波形スタジオプレイヤー＆履歴聴き比べ**: Web Audio波形表示、クリックシーク、ループ、再生速度切替（0.75x〜1.5x）、WAVダウンロード、生成テイクの聴き比べ
- **ローカル永続化 & JSON入出力**: プリセットは `data/presets.json`、生成音声は `data/audio/` に保存され、JSONエクスポート／インポートにも対応

## セットアップ & 起動

1. `.env` に `GEMINI_API_KEY` を設定します（`.env.example` 参照）。
2. 依存パッケージをインストールします:
   ```bash
   npm install
   ```
3. 開発モードで起動します（APIサーバー `http://127.0.0.1:3456` + フロントエンド `http://localhost:5173`）:
   ```bash
   npm run dev
   ```
4. 本番ビルド＆単一サーバー起動（`http://127.0.0.1:3456`）:
   ```bash
   npm run build
   npm start
   ```

## テスト

```bash
npm test
```
