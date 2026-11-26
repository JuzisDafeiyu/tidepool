@echo off
rem ---------------------------------------------------------------
rem  Xi - minimal verification in one shot (no pwsh needed).
rem
rem  Why: on some machines pwsh fails to start (0xC0000142); cmd
rem  still works. Run from anywhere:
rem      xi-plugins\tools\verify.cmd
rem
rem  NOTE: keep this file ASCII-only. cmd.exe reads .cmd in the OEM
rem  codepage; CJK text here breaks parsing (it did once).
rem ---------------------------------------------------------------
setlocal
cd /d "%~dp0..\.."

echo [1/34] node --check
node --check xi-plugins\xi-journal\lib\store.js
if errorlevel 1 goto fail
node --check xi-plugins\xi-memory\lib\experience.js
if errorlevel 1 goto fail
node --check xi-plugins\xi-observe\index.js
if errorlevel 1 goto fail
node --check xi-plugins\xi-video\index.js
if errorlevel 1 goto fail
node --check xi-plugins\xi-video\lib\watch-jobs.js
if errorlevel 1 goto fail
node --check xi-plugins\xi-video\lib\watch-signals.js
if errorlevel 1 goto fail
node --check xi-plugins\xi-phone\lib\prompt.js
if errorlevel 1 goto fail

echo.
echo [2/34] tsc --noEmit
node node_modules\typescript\bin\tsc -p xi-plugins\jsconfig.json --noEmit
if errorlevel 1 goto fail

echo.
echo [3/34] selfcheck
node xi-plugins\tools\selfcheck.mjs
if errorlevel 1 goto fail

echo.
echo [4/34] g1-verify (optional)
if exist data\tmp\g1-verify.mjs goto run_g1
echo   skip: data\tmp\g1-verify.mjs not found
goto after_g1
:run_g1
node data\tmp\g1-verify.mjs
if errorlevel 1 goto fail
:after_g1

echo.
echo [5/34] video-jobs-test (optional)
if exist data\tmp\video-jobs-test.mjs goto run_jobs
echo   skip: data\tmp\video-jobs-test.mjs not found
goto after_jobs
:run_jobs
node data\tmp\video-jobs-test.mjs
if errorlevel 1 goto fail
:after_jobs

echo.
echo [6/34] steam-test (optional)
if exist data\tmp\steam-test.mjs goto run_steam
echo   skip: data\tmp\steam-test.mjs not found
goto after_steam
:run_steam
node data\tmp\steam-test.mjs
if errorlevel 1 goto fail
:after_steam

echo.
echo [7/34] websearch-test (optional; node 16+ needed: linkedom uses ??=)
if exist data\tmp\websearch-test.mjs goto run_websearch
echo   skip: data\tmp\websearch-test.mjs not found
goto after_websearch
:run_websearch
if defined DSH_NODE goto run_websearch_dshnode
node data\tmp\websearch-test.mjs
goto after_websearch
:run_websearch_dshnode
"%DSH_NODE%" data\tmp\websearch-test.mjs
:after_websearch
if errorlevel 1 goto fail

echo.
echo [8/34] doc-test (optional; node 16+ needed)
if exist data\tmp\doc-test.mjs goto run_doc
echo   skip: data\tmp\doc-test.mjs not found
goto after_doc
:run_doc
if defined DSH_NODE goto run_doc_dshnode
node data\tmp\doc-test.mjs
goto after_doc
:run_doc_dshnode
"%DSH_NODE%" data\tmp\doc-test.mjs
:after_doc
if errorlevel 1 goto fail

echo.
echo [9/34] music-test (optional)
if exist data\tmp\music-test.mjs goto run_music
echo   skip: data\tmp\music-test.mjs not found
goto after_music
:run_music
if defined DSH_NODE goto run_music_dshnode
node data\tmp\music-test.mjs
goto after_music
:run_music_dshnode
"%DSH_NODE%" data\tmp\music-test.mjs
:after_music
if errorlevel 1 goto fail

echo.
echo [10/34] skills-test (optional)
if exist data\tmp\skills-test.mjs goto run_skills
echo   skip: data\tmp\skills-test.mjs not found
goto after_skills
:run_skills
if defined DSH_NODE goto run_skills_dshnode
node data\tmp\skills-test.mjs
goto after_skills
:run_skills_dshnode
"%DSH_NODE%" data\tmp\skills-test.mjs
:after_skills
if errorlevel 1 goto fail

echo.
echo [11/34] insight-test (optional)
if exist data\tmp\insight-test.mjs goto run_insight
echo   skip: data\tmp\insight-test.mjs not found
goto after_insight
:run_insight
if defined DSH_NODE goto run_insight_dshnode
node data\tmp\insight-test.mjs
goto after_insight
:run_insight_dshnode
"%DSH_NODE%" data\tmp\insight-test.mjs
:after_insight
if errorlevel 1 goto fail

echo.
echo [12/34] play-test (optional)
if exist data\tmp\play-test.mjs goto run_play
echo   skip: data\tmp\play-test.mjs not found
goto after_play
:run_play
if defined DSH_NODE goto run_play_dshnode
node data\tmp\play-test.mjs
goto after_play
:run_play_dshnode
"%DSH_NODE%" data\tmp\play-test.mjs
:after_play
if errorlevel 1 goto fail

echo.
echo [13/34] video-audit-test (optional)
if exist data\tmp\video-audit-test.mjs goto run_video_audit
echo   skip: data\tmp\video-audit-test.mjs not found
goto after_video_audit
:run_video_audit
if defined DSH_NODE goto run_video_audit_dshnode
node data\tmp\video-audit-test.mjs
goto after_video_audit
:run_video_audit_dshnode
"%DSH_NODE%" data\tmp\video-audit-test.mjs
:after_video_audit
if errorlevel 1 goto fail

echo.
echo [14/34] play-journal-test (optional)
if exist data\tmp\play-journal-test.mjs goto run_play_journal
echo   skip: data\tmp\play-journal-test.mjs not found
goto after_play_journal
:run_play_journal
if defined DSH_NODE goto run_play_journal_dshnode
node data\tmp\play-journal-test.mjs
goto after_play_journal
:run_play_journal_dshnode
"%DSH_NODE%" data\tmp\play-journal-test.mjs
:after_play_journal
if errorlevel 1 goto fail

echo.
echo [15/34] play-history-test (optional)
if exist data\tmp\play-history-test.mjs goto run_play_history
echo   skip: data\tmp\play-history-test.mjs not found
goto after_play_history
:run_play_history
if defined DSH_NODE goto run_play_history_dshnode
node data\tmp\play-history-test.mjs
goto after_play_history
:run_play_history_dshnode
"%DSH_NODE%" data\tmp\play-history-test.mjs
:after_play_history
if errorlevel 1 goto fail

echo.
echo [16/34] stickers-picker-test (optional)
if exist data\tmp\stickers-picker-test.mjs goto run_stickers_picker
echo   skip: data\tmp\stickers-picker-test.mjs not found
goto after_stickers_picker
:run_stickers_picker
if defined DSH_NODE goto run_stickers_picker_dshnode
node data\tmp\stickers-picker-test.mjs
goto after_stickers_picker
:run_stickers_picker_dshnode
"%DSH_NODE%" data\tmp\stickers-picker-test.mjs
:after_stickers_picker
if errorlevel 1 goto fail

echo.
echo [17/34] stickers-store-test (optional)
if exist data\tmp\stickers-store-test.mjs goto run_stickers_store
echo   skip: data\tmp\stickers-store-test.mjs not found
goto after_stickers_store
:run_stickers_store
if defined DSH_NODE goto run_stickers_store_dshnode
node data\tmp\stickers-store-test.mjs
goto after_stickers_store
:run_stickers_store_dshnode
"%DSH_NODE%" data\tmp\stickers-store-test.mjs
:after_stickers_store
if errorlevel 1 goto fail

echo.
echo [18/34] stickers-tools-test (optional)
if exist data\tmp\stickers-tools-test.mjs goto run_stickers_tools
echo   skip: data\tmp\stickers-tools-test.mjs not found
goto after_stickers_tools
:run_stickers_tools
if defined DSH_NODE goto run_stickers_tools_dshnode
node data\tmp\stickers-tools-test.mjs
goto after_stickers_tools
:run_stickers_tools_dshnode
"%DSH_NODE%" data\tmp\stickers-tools-test.mjs
:after_stickers_tools
if errorlevel 1 goto fail

echo.
echo [19/34] image-registry-test (optional)
if exist data\tmp\image-registry-test.mjs goto run_image_registry
echo   skip: data\tmp\image-registry-test.mjs not found
goto after_image_registry
:run_image_registry
if defined DSH_NODE goto run_image_registry_dshnode
node data\tmp\image-registry-test.mjs
goto after_image_registry
:run_image_registry_dshnode
"%DSH_NODE%" data\tmp\image-registry-test.mjs
:after_image_registry
if errorlevel 1 goto fail

echo.
echo [20/34] image-comfy-test (optional)
if exist data\tmp\image-comfy-test.mjs goto run_image_comfy
echo   skip: data\tmp\image-comfy-test.mjs not found
goto after_image_comfy
:run_image_comfy
if defined DSH_NODE goto run_image_comfy_dshnode
node data\tmp\image-comfy-test.mjs
goto after_image_comfy
:run_image_comfy_dshnode
"%DSH_NODE%" data\tmp\image-comfy-test.mjs
:after_image_comfy
if errorlevel 1 goto fail

echo.
echo [21/34] image-store-test (optional)
if exist data\tmp\image-store-test.mjs goto run_image_store
echo   skip: data\tmp\image-store-test.mjs not found
goto after_image_store
:run_image_store
if defined DSH_NODE goto run_image_store_dshnode
node data\tmp\image-store-test.mjs
goto after_image_store
:run_image_store_dshnode
"%DSH_NODE%" data\tmp\image-store-test.mjs
:after_image_store
if errorlevel 1 goto fail

echo.
echo [22/34] image-jobs-test (optional)
if exist data\tmp\image-jobs-test.mjs goto run_image_jobs
echo   skip: data\tmp\image-jobs-test.mjs not found
goto after_image_jobs
:run_image_jobs
if defined DSH_NODE goto run_image_jobs_dshnode
node data\tmp\image-jobs-test.mjs
goto after_image_jobs
:run_image_jobs_dshnode
"%DSH_NODE%" data\tmp\image-jobs-test.mjs
:after_image_jobs
if errorlevel 1 goto fail

echo.
echo [23/34] image-tools-test (optional)
if exist data\tmp\image-tools-test.mjs goto run_image_tools
echo   skip: data\tmp\image-tools-test.mjs not found
goto after_image_tools
:run_image_tools
if defined DSH_NODE goto run_image_tools_dshnode
node data\tmp\image-tools-test.mjs
goto after_image_tools
:run_image_tools_dshnode
"%DSH_NODE%" data\tmp\image-tools-test.mjs
:after_image_tools
if errorlevel 1 goto fail

echo.
echo [24/34] dialog-turn-test (optional)
if exist data\tmp\dialog-turn-test.mjs goto run_dialog_turn
echo   skip: data\tmp\dialog-turn-test.mjs not found
goto after_dialog_turn
:run_dialog_turn
if defined DSH_NODE goto run_dialog_turn_dshnode
node data\tmp\dialog-turn-test.mjs
goto after_dialog_turn
:run_dialog_turn_dshnode
"%DSH_NODE%" data\tmp\dialog-turn-test.mjs
:after_dialog_turn
if errorlevel 1 goto fail

echo.
echo [25/34] image-tools-gate-test (optional)
if exist data\tmp\image-tools-gate-test.mjs goto run_tool_gate
echo   skip: data\tmp\image-tools-gate-test.mjs not found
goto after_tool_gate
:run_tool_gate
if defined DSH_NODE goto run_tool_gate_dshnode
node data\tmp\image-tools-gate-test.mjs
goto after_tool_gate
:run_tool_gate_dshnode
"%DSH_NODE%" data\tmp\image-tools-gate-test.mjs
:after_tool_gate
if errorlevel 1 goto fail

echo.
echo [26/34] image-outcomes-test (optional)
if exist data\tmp\image-outcomes-test.mjs goto run_image_outcomes
echo   skip: data\tmp\image-outcomes-test.mjs not found
goto after_image_outcomes
:run_image_outcomes
if defined DSH_NODE goto run_image_outcomes_dshnode
node data\tmp\image-outcomes-test.mjs
goto after_image_outcomes
:run_image_outcomes_dshnode
"%DSH_NODE%" data\tmp\image-outcomes-test.mjs
:after_image_outcomes
if errorlevel 1 goto fail

echo.
echo [27/34] image-kick-test (optional)
if exist data\tmp\image-kick-test.mjs goto run_image_kick
echo   skip: data\tmp\image-kick-test.mjs not found
goto after_image_kick
:run_image_kick
if defined DSH_NODE goto run_image_kick_dshnode
node data\tmp\image-kick-test.mjs
goto after_image_kick
:run_image_kick_dshnode
"%DSH_NODE%" data\tmp\image-kick-test.mjs
:after_image_kick
if errorlevel 1 goto fail

echo.
echo [28/34] budget-test (optional)
if exist data\tmp\budget-test.mjs goto run_budget
echo   skip: data\tmp\budget-test.mjs not found
goto after_budget
:run_budget
if defined DSH_NODE goto run_budget_dshnode
node data\tmp\budget-test.mjs
goto after_budget
:run_budget_dshnode
"%DSH_NODE%" data\tmp\budget-test.mjs
:after_budget
if errorlevel 1 goto fail

echo.
echo.
echo [29/34] own-time-vitality-test (optional)
if exist data\tmp\own-time-vitality-test.mjs goto run_vitality
echo   skip
goto after_vitality
:run_vitality
if defined DSH_NODE goto run_vitality_dshnode
node data\tmp\own-time-vitality-test.mjs
goto after_vitality
:run_vitality_dshnode
"%DSH_NODE%" data\tmp\own-time-vitality-test.mjs
:after_vitality
if errorlevel 1 goto fail
echo.
echo [30/34] own-time-timeline-test (optional)
if exist data\tmp\own-time-timeline-test.mjs goto run_timeline
echo   skip
goto after_timeline
:run_timeline
if defined DSH_NODE goto run_timeline_dshnode
node data\tmp\own-time-timeline-test.mjs
goto after_timeline
:run_timeline_dshnode
"%DSH_NODE%" data\tmp\own-time-timeline-test.mjs
:after_timeline
if errorlevel 1 goto fail
echo.
echo [31/34] own-time-state-test (optional)
if exist data\tmp\own-time-state-test.mjs goto run_state
echo   skip
goto after_state
:run_state
if defined DSH_NODE goto run_state_dshnode
node data\tmp\own-time-state-test.mjs
goto after_state
:run_state_dshnode
"%DSH_NODE%" data\tmp\own-time-state-test.mjs
:after_state
if errorlevel 1 goto fail
echo.
echo.
echo [32/34] own-time-prompt-test (optional)
if exist data\tmp\own-time-prompt-test.mjs goto run_ot_prompt
echo   skip
goto after_ot_prompt
:run_ot_prompt
if defined DSH_NODE goto run_ot_prompt_dshnode
node data\tmp\own-time-prompt-test.mjs
goto after_ot_prompt
:run_ot_prompt_dshnode
"%DSH_NODE%" data\tmp\own-time-prompt-test.mjs
:after_ot_prompt
if errorlevel 1 goto fail
echo.
echo.
echo [33/34] own-time-driver-test (optional)
if exist data\tmp\own-time-driver-test.mjs goto run_ot_driver
echo   skip
goto after_ot_driver
:run_ot_driver
if defined DSH_NODE goto run_ot_driver_dshnode
node data\tmp\own-time-driver-test.mjs
goto after_ot_driver
:run_ot_driver_dshnode
"%DSH_NODE%" data\tmp\own-time-driver-test.mjs
:after_ot_driver
if errorlevel 1 goto fail
echo.
echo [34/34] done
echo ALL OK
exit /b 0

:fail
echo.
echo FAILED - see the output above
exit /b 1
