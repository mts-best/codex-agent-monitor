"""Join dependency-free browser sources for the board's local asset endpoints."""
from pathlib import Path
base=Path(__file__).resolve().parent
for target, files in [
    ('app.js',['metrics.js','routing.js','client.js','sources.js','flow.js','flow_export.js',
               'context_chart.js','context.js','desk.js','flow_files.js','workflow_graph.js',
               'workflow_edit.js','studio.js']),
    ('app.css',['base.css','desk.css','flow.css','context.css','context_chart.css','sources.css',
                'studio.css','workflow_graph.css','workflow_edit.css'])
]:
    data='\n'.join((base/file).read_text('utf-8').strip() for file in files)
    (base/target).write_text(data+'\n', encoding='utf-8')
