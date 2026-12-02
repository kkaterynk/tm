# Прогноз трудомісткості (ML)

Текст задачі — основний вхід; оцінка виконавця — **опційна**; історія завершених задач дошки — опційна адаптація.

| Режим (на задачу) | Коли | Що робить |
|---|---|---|
| `text` | оцінки немає | прогноз лише за текстом (TF-IDF Ridge, навчено на ~23 тис. задач JOSSE) |
| `estimate_raw` | оцінка ≤ 8 год | сира оцінка виконавця |
| `estimate_text` | оцінка > 8 год | оцінка + невелика текстова поправка |
| + історія | є завершені задачі з фактом | ієрархічно: команда n/(n+1)·медіана(30) + виконавець n_p/(n_p+3)·(медіана виконавця − медіана команди); лише якщо прогноз ≥ 8 год |

## Чого чекати (результати на JOSSE, project-wise CV)
* Лише текст: MAE ≈ −2,5 % відносно константи; медіанна точність і частка «у межах ×2» **не краща** за константу. Це оцінка порядку величини, а не точний прогноз.
* Текст поверх оцінки: MAE −1,7 %, RMSE −3,3 % (оцінки > 8 год).
* Модель навчена на **англомовних** задачах JIRA. Для інших мов текст майже не розпізнається — інтерфейс показує попередження (`lowConfidence`, покриття слів < 30 %). Для українських текстів потрібне донавчання на ваших даних (нижче).

**Чому текстова поправка лише для оцінок > 8 год:** на малих оцінках вона погіршує результат (частка у межах ×2 −7 п.п., p_Holm = 0,004; текст дає слабкий сигнал, а малі оцінки виконавців самі точні) — докладно в `TEXT_ALL_TASKS_AND_EXECUTORS.md` дослідницького архіву.

## Історія по виконавцях: що зберігається
`task.completedBy` (виконавець на момент завершення), `task.actualHours`, `task.completedAt`, `task.effortPrediction.muLog` (μ без історії; залишок = log1p(факт) − muLog). Окремої таблиці немає: залишки рахуються на льоту для останніх 30 завершених задач виконавця й 30 задач команди (та сама версія моделі). Виконавець без історії отримує командний зсув. Залишки не показуються іншим учасникам, але зберігаються в БД — це персональні дані про продуктивність, їх використання треба узгодити з командою.

## Як це працює в застосунку
* `POST /api/effort/predict` — прогноз для чернетки (title, description, estimateHours?, boardId?). Нічого не зберігає.
* При створенні/редагуванні задачі прогноз зберігається в `task.effortPrediction` (разом із `muLog` — для залишків історії). Після завершення задачі прогноз «заморожується».
* Завершення = перенесення в колонку «готово» (`column.isDone`, або назва Done/Completed/Готово/Виконано/Завершено/Закрито) → `completedAt`. Фактичні години вводяться у вікні задачі.
* `GET /api/effort/evaluation?boardId=` — тіньова оцінка: MAE моделі проти MAE оцінки виконавця, частка у межах ×2, покриття інтервалу p10–p90, по режимах. До 30 завершених задач висновків робити не можна.
* Збій або відсутність моделі не ламають задачі: прогноз просто вимикається (`EFFORT_ENABLED`, `EFFORT_MODEL_PATH`).

## Донавчання на даних команди
```bash
cd backend && node scripts/export-effort-data.js ../effort-tasks.csv     # завершені задачі з фактом
python ml/retrain.py --tasks effort-tasks.csv --out backend/models/effort-model.json [--pool-corpus josse.csv]
# перезапустити backend; evaluation покаже, чи нова модель краща
```
Потрібні сотні завершених задач; без `--pool-corpus` текстова частина навчається лише на них. Нова версія моделі скидає історію (залишки різних версій не змішуються).

## Тести
`cd backend && npm run test:effort` — паритет TypeScript-інференсу з Python на 70 еталонних прикладах (включно з українським текстом, емодзі, порожнім і дуже довгим) + поведінка режимів, історії та валідації. Для Python-частини: `ml/effort_model` (копія `core/tiered_predictor` із дослідницького репозиторію, там 9 тестів).

## Зміни (розподіл задач)
- `TasksService.update`: зміна `assigneeId` тепер перераховує прогноз (прогноз залежить від історії виконавця).
- `EffortService.evaluation()` враховує лише задачі з прогнозом поточної `modelVersion`; решту повертає як `excluded_other_model_versions`.
- Опційна модель з ембедингами: `backend/models/effort-model.embeddings.json` (`EFFORT_MODEL_PATH`); вимагає `@xenova/transformers`, ідентичність ембедингів у Node не перевірена. За замовчуванням — TF-IDF (різниця MAE ≈ −0.46%, практично несуттєва).
- Планувальник: див. `docs/PLANNING.md`.

## Estimate threshold (8 h vs 4 h)
Executor estimates up to `raw_threshold` are used as-is (rule E1); above it the text-corrected stack is applied. The threshold is a model parameter (`retrain.py --raw-threshold`, default 8).
A cross-validation re-run on JOSSE (4329 tasks, 5 seeds, group folds) with threshold 4 instead of 8 gave: overall MAE 6.345 vs 6.326 h (+0.3%, ΔMAE 95% CI [−0.003, 0.043]), Within-2x 73.8% vs 74.6%; on the 4–8 h slice (700 tasks) MAE 3.59 vs 3.47 h and Within-2x 71.3% vs 76.1%. Estimates ≤ 4 h and > 8 h are unaffected. So lowering the threshold is not supported by the data (no significant gain, a small loss on 4–8 h estimates); the default stays 8. Results: `data/experiments/text_prior_study_t4/threshold_comparison.csv` in the research repo.

## History gate (set to 4 h)
The team/executor history layer is applied when the forecast p50 ≥ `history_gate`. It is set to **4 h** (project decision: more short and medium tasks benefit from adaptation and are covered by the thesis evaluation). For transparency: on JOSSE with project history (4329 tasks, 5 seeds), gate 4 vs the earlier gate 8 gave overall MAE 5.965 vs 5.955 h (ΔMAE +0.010, 95% CI [−0.005, 0.026], not significant) and Within-2x 73.0% vs 73.7%; on 4–8 h estimates Within-2x fell from 76.2% to 72.4%. Executor-level history is validated only by simulation. To restore 8, set `params.history_gate` to 8.0 in the model JSON (the model version changes, so team history restarts). Results: `gate_4_vs_8.csv` in the research repo.

## Both thresholds are 4 h
`raw_threshold` and `history_gate` are both 4 h in the shipped model (retrained with `experiments/train_tiered_predictor.py --raw-threshold 4 --history-gate 4`; the stack is unchanged because it is fit on all expert rows, only the p10–p90 calibrations of the two estimate modes were refit). The forecast panel reads the threshold from the model (`rawThreshold` in the API response), so its wording follows the model. Cross-validation on JOSSE showed this setting is not better than 8 h (see above): for 4–8 h estimates the text-adjusted mode scores Within-2x 71.3% vs 76.1% when the estimate is kept as is. To go back, retrain with `--raw-threshold 8 --history-gate 8`.
The optional embeddings model (`effort-model.embeddings.json`) was provided externally and is left unchanged (raw_threshold 8, history_gate 4); it would need retraining with the embedder to switch.
