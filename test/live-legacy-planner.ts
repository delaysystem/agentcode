import { strict as assert } from 'node:assert';
import { access, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { XMLParser } from 'fast-xml-parser';
import { Harness, loadSettings, metadataFiles, write } from '../launcher.ts';

await loadSettings();
const project=resolve(import.meta.dir,'..'),corpus=join(project,'agents-example-2');
const directory=join(corpus,'force-app/main/default/genAiPlannerBundles/Coral_Cloud_Employee_Agent');
const source=join(directory,'Coral_Cloud_Employee_Agent.genAiPlannerBundle');
const out=await mkdtemp(join(tmpdir(),'agentcode-legacy-')),harness=await new Harness().start(join(out,'state'));
const list=(v:any)=>v==null?[]:Array.isArray(v)?v:[v];
try {
  const planner=new XMLParser({parseTagValue:false}).parse(await readFile(source,'utf8')).GenAiPlannerBundle;
  const expected=[...list(planner.plannerActions).map((a:any)=>({action:a,path:join(directory,'plannerActions',a.fullName)})),...list(planner.localTopics).flatMap((topic:any)=>list(topic.localActions).map((a:any)=>({action:a,path:join(directory,'localActions',topic.fullName,a.fullName)})))];
  // Broad discovery includes another real export of the same bundle. The
  // selected bundle's own schema files must still resolve uniquely.
  const result=await harness.command('describe-source',{source,metadataRoot:corpus,metadata:await metadataFiles(corpus,source),parseOptions:{sourcePreference:'requested'}});
  assert.equal(result.description.format,'legacyxml');assert.equal(Object.keys(result.description.actions).length,expected.length);
  assert.equal(result.diagnostics.filter((d:any)=>d.code==='ACTION_SCHEMA_NOT_FOUND').length,0);
  for(const {action,path} of expected) {
    const actual=result.description.actions[action.localDeveloperName??action.developerName??action.fullName];assert.ok(actual);
    for(const direction of ['input','output'])assert.deepEqual(actual[direction+'Schema'],JSON.parse(await readFile(join(path,direction,'schema.json'),'utf8')));
  }
  const global=planner.plannerActions,globalName=global.localDeveloperName;
  assert.ok(result.description.actions[globalName].inputSchema.required.includes('query'));
  const service=join(project,'agents-example-1/03-agentforce-genai-xml/coral-cloud-service'),serviceSource=join(service,'genAiPlannerBundles/Coral_Cloud_Agent/Coral_Cloud_Agent.genAiPlannerBundle.xml');
  const referenced=await harness.command('describe-source',{source:serviceSource,metadataRoot:service,metadata:await metadataFiles(service,serviceSource),parseOptions:{sourcePreference:'requested'}});
  for(const name of ['Create_Booking','Generate_Personalized_Schedule_SA'])for(const direction of ['input','output'])assert.deepEqual(referenced.description.actions[name][direction+'Schema'],JSON.parse(await readFile(join(service,'genAiFunctions',name,direction,'schema.json'),'utf8')));
  const root=join(out,'metadata'),selected=join(root,'selected'),other=join(root,'other-export');
  await cp(directory,selected,{recursive:true});await cp(directory,other,{recursive:true});
  const copiedSource=join(selected,basename(source)),actionDir=join(selected,'plannerActions',global.fullName),input=join(actionDir,'input/schema.json'),output=join(actionDir,'output/schema.json');
  const describe=async()=>harness.command('describe-source',{source:copiedSource,metadataRoot:root,metadata:await metadataFiles(root,copiedSource),parseOptions:{sourcePreference:'requested'}});
  await rm(input);await assert.rejects(access(input));
  const missing=await describe();assert.ok(missing.diagnostics.some((d:any)=>d.code==='ACTION_SCHEMA_NOT_FOUND'&&d.message.includes(globalName+'/input')));assert.equal(missing.description.actions[globalName].inputSchema,undefined);
  await cp(join(directory,'plannerActions',global.fullName,'input/schema.json'),input);
  const alternate=join(actionDir,'inputSchema.json');await cp(input,alternate);assert.ok((await stat(alternate)).isFile());
  const ambiguous=await describe();assert.ok(ambiguous.diagnostics.some((d:any)=>d.code==='ACTION_SCHEMA_NOT_FOUND'&&d.message.includes(globalName+'/input')));
  await rm(alternate);await rm(output);await assert.rejects(access(output));
  const missingOutput=await describe();assert.ok(missingOutput.diagnostics.some((d:any)=>d.code==='ACTION_SCHEMA_NOT_FOUND'&&d.message.includes(globalName+'/output')));assert.equal(missingOutput.description.actions[globalName].outputSchema,undefined);
  // Snapshot-excluded Salesforce-owned standard actions (manifest
  // excludedStandardReferences) exist in no org: without an exclusion the
  // missing reference rejects; with it the compiler skips (warning) and the
  // remaining bundle still describes.
  const excludedDir=join(out,'excluded'),excludedSource=join(excludedDir,'Agent.genAiPlannerBundle');
  await mkdir(excludedDir,{recursive:true});
  await writeFile(excludedSource,'<GenAiPlannerBundle><genAiFunctions><functionName>EmployeeCopilot__QueryRecords</functionName></genAiFunctions></GenAiPlannerBundle>');
  const excludedMeta=await metadataFiles(excludedDir,excludedSource);
  const rejected=await harness.command('describe-source',{source:excludedSource,metadataRoot:excludedDir,metadata:excludedMeta,parseOptions:{sourcePreference:'requested'}});
  assert.ok(rejected.diagnostics.some((d:any)=>d.code==='FUNCTION_REFERENCE_NOT_FOUND'));
  const skipped=await harness.command('describe-source',{source:excludedSource,metadataRoot:excludedDir,metadata:excludedMeta,parseOptions:{sourcePreference:'requested',excludedReferences:['GenAiFunction:EmployeeCopilot__QueryRecords']}});
  assert.ok(!skipped.diagnostics.some((d:any)=>d.code==='FUNCTION_REFERENCE_NOT_FOUND'));
  assert.ok(skipped.diagnostics.some((d:any)=>d.code==='EXCLUDED_STANDARD_REFERENCE'&&d.severity==='warning'));
  assert.deepEqual(skipped.description.actions,{});
  await write(out,'verification.json',{source,actions:expected.length,plannerActions:list(planner.plannerActions).length,localActions:expected.length-list(planner.plannerActions).length,scopedDiscovery:true,missingRejected:true,ambiguousRejected:true,excludedSkipped:true});
  console.log('Real Coral Cloud XML: '+expected.length+' action input/output schemas matched independent filesystem reads; missing/ambiguous schemas rejected without borrowing from other exports; snapshot-excluded standard references skipped. '+out);
} finally {await harness.close();}
